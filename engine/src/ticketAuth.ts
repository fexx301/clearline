import { verifyMessage } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { canonicalJSON } from "./canonical.ts";
import type { HexAddress, ObligationTicket, Verdict } from "./types.ts";

export interface SignedObligationTicket {
  ticket: ObligationTicket;
  signer: HexAddress;
  signature: `0x${string}`;
}

/** Canonical signing payload bound strictly to payer, payee, amount, epoch, nonce, and SLA hash. */
export function serializeTicketForSigning(ticket: ObligationTicket): string {
  return canonicalJSON({
    domain: "Clearline.ObligationTicket.v1",
    id: ticket.id,
    epochId: ticket.epochId,
    payer: ticket.payer.toLowerCase(),
    payee: ticket.payee.toLowerCase(),
    amountRaw: ticket.amountRaw.toString(),
    nonce: ticket.nonce,
    slaHash: ticket.slaHash.toLowerCase(),
    expiryUnix: ticket.expiryUnix,
  });
}

/** Signs an obligation ticket directly with the paying operator's own private key. */
export async function signObligationTicket(
  payerAccount: PrivateKeyAccount,
  ticket: ObligationTicket,
): Promise<SignedObligationTicket> {
  const payload = serializeTicketForSigning(ticket);
  const signature = await payerAccount.signMessage({ message: payload });
  return {
    ticket,
    signer: payerAccount.address,
    signature,
  };
}

/**
 * Cryptographically verifies that a ticket was genuinely signed by `ticket.payer` —
 * proving the clearinghouse cannot forge or inflate any operator's bill without their key.
 */
export async function verifyObligationTicketSignature(
  signed: SignedObligationTicket,
): Promise<Verdict<{ verifiedPayer: HexAddress }>> {
  const payload = serializeTicketForSigning(signed.ticket);
  const valid = await verifyMessage({
    address: signed.ticket.payer,
    message: payload,
    signature: signed.signature,
  });

  if (!valid) {
    return {
      ok: false,
      code: "FORGED_TICKET_SIGNATURE",
      reason: `Ticket ${signed.ticket.id} signature does not match payer ${signed.ticket.payer}; clearinghouse cannot forge or alter an operator's bill`,
      details: {
        ticketId: signed.ticket.id,
        claimedPayer: signed.ticket.payer,
        suppliedSigner: signed.signer,
      },
    };
  }

  return { ok: true, data: { verifiedPayer: signed.ticket.payer } };
}
