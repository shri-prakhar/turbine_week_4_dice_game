import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { AnchorDiceGameQ425 } from "../target/types/anchor_dice_game_q4_25";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { expect } from "chai";
import nacl from "tweetnacl";

const ED25519_PROGRAM_ID = new PublicKey(
  "Ed25519SigVerify111111111111111111111111111"
);
const SYSVAR_INSTRUCTIONS_ID = new PublicKey(
  "Sysvar1nstructions1111111111111111111111111"
);

describe("anchor-dice-game-q4-25", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace
    .anchorDiceGameQ425 as Program<AnchorDiceGameQ425>;

  const house = Keypair.generate();
  const player = Keypair.generate();

  const LAMPORTS_PER_SOL = 1e9;
  const initAmount = 5 * LAMPORTS_PER_SOL;
  const betAmount = 0.1 * LAMPORTS_PER_SOL;
  const seed = new anchor.BN("12345678901234567890", 10);
  const roll = 50;

  let vaultPda: PublicKey;
  let betPda: PublicKey;

  function seedToLeBytes(s: anchor.BN): Buffer {
    const hex = s.toString(16).padStart(32, "0").slice(-32);
    return Buffer.from(hex, "hex").reverse();
  }

  before(async () => {
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), house.publicKey.toBuffer()],
      program.programId
    );
    vaultPda = vault;
    const [bet] = PublicKey.findProgramAddressSync(
      [Buffer.from("bet"), vaultPda.toBuffer(), seedToLeBytes(seed)],
      program.programId
    );
    betPda = bet;
  });

  it("funds house and player", async () => {
    await provider.connection.requestAirdrop(
      house.publicKey,
      10 * LAMPORTS_PER_SOL
    );
    await provider.connection.requestAirdrop(
      player.publicKey,
      10 * LAMPORTS_PER_SOL
    );
    await new Promise((r) => setTimeout(r, 500));
  });

  it("initialize: house creates vault", async () => {
    await program.methods
      .initialize(new anchor.BN(initAmount.toString()))
      .accounts({
        house: house.publicKey,
        vault: vaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([house])
      .rpc();
    const vaultBalance = await provider.connection.getBalance(vaultPda);
    expect(vaultBalance).to.equal(initAmount);
  });

  it("place_bet: player places bet", async () => {
    await program.methods
      .placeBet(seed, roll, new anchor.BN(betAmount.toString()))
      .accounts({
        player: player.publicKey,
        house: house.publicKey,
        vault: vaultPda,
        bet: betPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
    const betAccount = await program.account.bet.fetch(betPda);
    expect(betAccount.player.equals(player.publicKey)).to.be.true;
    expect(betAccount.amount.toNumber()).to.equal(betAmount);
    expect(betAccount.roll).to.equal(roll);
    expect(betAccount.seed.toString()).to.equal(seed.toString(10));
  });

  it("resolve_bet: house resolves with Ed25519 signature", async () => {
    const betAccount = await program.account.bet.fetch(betPda);
    const message = buildBetToSlice(
      betAccount.player,
      betAccount.seed,
      betAccount.slot,
      betAccount.amount,
      betAccount.roll,
      betAccount.bump
    );
    const signature = nacl.sign.detached(
      Buffer.from(message),
      house.secretKey
    );
    const ed25519Ix = createEd25519Instruction(
      Buffer.from(house.publicKey.toBuffer()),
      Buffer.from(signature),
      Buffer.from(message)
    );
    const resolveIx = await program.methods
      .resolveBet(Buffer.from(signature))
      .accounts({
        house: house.publicKey,
        player: player.publicKey,
        vault: vaultPda,
        bet: betPda,
        instructionSysvar: SYSVAR_INSTRUCTIONS_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    await provider.sendAndConfirm(new Transaction().add(ed25519Ix, resolveIx), [
      house,
    ]);
    try {
      await program.account.bet.fetch(betPda);
      expect.fail("Bet account should be closed");
    } catch {
      // expected: bet closed after resolve
    }
  });

  it("refund_bet fails before timeout", async () => {
    const seed2 = new anchor.BN("98765432109876543210", 10);
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), house.publicKey.toBuffer()],
      program.programId
    );
    const [bet] = PublicKey.findProgramAddressSync(
      [Buffer.from("bet"), vault.toBuffer(), seedToLeBytes(seed2)],
      program.programId
    );
    await program.methods
      .placeBet(seed2, 60, new anchor.BN(betAmount.toString()))
      .accounts({
        player: player.publicKey,
        house: house.publicKey,
        vault,
        bet,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
    let threw = false;
    try {
      await program.methods
        .refundBet()
        .accounts({
          player: player.publicKey,
          house: house.publicKey,
          vault,
          bet,
          systemProgram: SystemProgram.programId,
        })
        .signers([player])
        .rpc();
    } catch {
      threw = true;
    }
    expect(threw).to.be.true;
  });
});

function buildBetToSlice(
  player: PublicKey,
  seed: anchor.BN,
  slot: anchor.BN,
  amount: anchor.BN,
  roll: number,
  bump: number
): Buffer {
  return Buffer.concat([
    player.toBuffer(),
    leBytes(seed, 16),
    leBytes(slot, 8),
    leBytes(amount, 8),
    Buffer.from([roll, bump]),
  ]);
}

function leBytes(n: anchor.BN, size: number): Buffer {
  const hex = n.toString(16).padStart(size * 2, "0").slice(-size * 2);
  return Buffer.from(hex, "hex").reverse();
}

function createEd25519Instruction(
  publicKey: Buffer,
  signature: Buffer,
  message: Buffer
): TransactionInstruction {
  const data = Buffer.alloc(2 + 14 + 32 + 64 + message.length);
  let off = 0;
  data.writeUInt8(1, off++);
  data.writeUInt8(0, off++);
  data.writeUInt16LE(48, off);
  off += 2;
  data.writeUInt16LE(0xffff, off);
  off += 2;
  data.writeUInt16LE(16, off);
  off += 2;
  data.writeUInt16LE(0xffff, off);
  off += 2;
  data.writeUInt16LE(112, off);
  off += 2;
  data.writeUInt16LE(message.length, off);
  off += 2;
  data.writeUInt16LE(0xffff, off);
  Buffer.from(publicKey).copy(data, 16);
  Buffer.from(signature).copy(data, 48);
  Buffer.from(message).copy(data, 112);
  return new TransactionInstruction({
    programId: ED25519_PROGRAM_ID,
    keys: [],
    data,
  });
}
