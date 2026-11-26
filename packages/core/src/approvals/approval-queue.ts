import { WalletError, ProviderRpcError } from "../errors";

/** A site may have at most this many requests waiting for the user (anti-spam). */
export const MAX_PENDING_PER_ORIGIN = 3;
import type { Approval, ApprovalDecision, ApprovalType } from "../types";

interface Pending {
  approval: Approval;
  resolve: (d: ApprovalDecision) => void;
}

/**
 * Every request that needs the user (connect, sign, send, switch chain) waits here
 * until the approval UI resolves it. Kept in memory: if the MV3 service worker restarts,
 * pending requests are lost and the dApp must retry (MetaMask behaves the same way).
 */
export class ApprovalQueue {
  private pending = new Map<string, Pending>();
  private listeners = new Set<(event: { kind: "added"; approval: Approval } | { kind: "changed" }) => void>();

  request(origin: string, type: ApprovalType, params: Record<string, unknown>): Promise<ApprovalDecision> {
    // Like MetaMask: one connect / chain request per site at a time, and a small cap overall,
    // so a site cannot flood the user with approval windows.
    const mine = [...this.pending.values()].filter((p) => p.approval.origin === origin);
    const singleton: ApprovalType[] = ["connect", "switch_chain", "add_chain"];
    if (singleton.includes(type) && mine.some((p) => p.approval.type === type)) {
      return Promise.reject(new ProviderRpcError(-32002, "Request already pending. Open ACF Wallet to continue."));
    }
    if (mine.length >= MAX_PENDING_PER_ORIGIN) {
      return Promise.reject(new ProviderRpcError(-32002, "Too many pending requests from this site. Open ACF Wallet to respond."));
    }
    const approval: Approval = { id: crypto.randomUUID(), origin, type, params, createdAt: Date.now() };
    return new Promise<ApprovalDecision>((resolve) => {
      this.pending.set(approval.id, { approval, resolve });
      this.emit({ kind: "added", approval });
      this.emit({ kind: "changed" });
    });
  }

  list(): Approval[] {
    return [...this.pending.values()].map((p) => p.approval).sort((a, b) => a.createdAt - b.createdAt);
  }

  resolve(id: string, decision: ApprovalDecision): void {
    const p = this.pending.get(id);
    if (!p) throw new WalletError("UNKNOWN_APPROVAL", "This request is no longer pending");
    this.pending.delete(id);
    p.resolve(decision);
    this.emit({ kind: "changed" });
  }

  /** Rejects everything, e.g. when the approval window is closed or the wallet is locked. */
  rejectAll(): void {
    for (const id of [...this.pending.keys()]) this.resolve(id, { approved: false });
  }

  onChange(listener: (event: { kind: "added"; approval: Approval } | { kind: "changed" }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: { kind: "added"; approval: Approval } | { kind: "changed" }) {
    for (const l of this.listeners) l(event);
  }
}
