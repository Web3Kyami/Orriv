"use client";
import { useEffect, useRef, useState } from "react";
import { useLiveSession } from "./ConnectSessionProvider";
import { parseAndValidateApprovalEnvelope, type UnsignedApprovalRequest } from "../frontend/live/approval-envelope";

type Context = { chainId: number; approvable: boolean; blockers: string[]; approvalMessage: string; guard: {address:string;runtimeCodeHash:string}; signer:{address:string;fingerprint:string}; proposal:{proposalId:string;action:Record<string,unknown>;expiry:string;policyEpoch:string} };
const isAddress = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v);
const isHash = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
function isContext(value: unknown, guard: string, hash: string, signer: string, proposalId: string): value is Context {
  if (!value || typeof value !== "object") return false;
  const v = value as Context;
  return v.chainId === 9800 && v.approvable === true && Array.isArray(v.blockers) && v.blockers.length === 0
    && isAddress(v.guard?.address) && v.guard.address.toLowerCase() === guard.toLowerCase()
    && isHash(v.guard.runtimeCodeHash) && v.guard.runtimeCodeHash.toLowerCase() === hash.toLowerCase()
    && isAddress(v.signer?.address) && v.signer.address.toLowerCase() === signer.toLowerCase() && isHash(v.signer.fingerprint)
    && isHash(v.proposal?.proposalId) && v.proposal.proposalId.toLowerCase() === proposalId.toLowerCase()
    && !!v.proposal.action && typeof v.proposal.action === "object" && typeof v.proposal.expiry === "string" && typeof v.proposal.policyEpoch === "string"
    && typeof v.approvalMessage === "string" && /^0x(?:[0-9a-f]{2})+$/i.test(v.approvalMessage) && v.approvalMessage.length <= 16386;
}
function bytes(hex: string): Uint8Array { return Uint8Array.from(hex.slice(2).match(/../g) ?? [], part => parseInt(part, 16)); }
async function digest(hex: string): Promise<string> { const v=bytes(hex); const input=new ArrayBuffer(v.length); new Uint8Array(input).set(v); return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", input)), x=>x.toString(16).padStart(2,"0")).join(""); }

export function LiveApproval({ proposalId, guard, guardHash, canApprove }: { proposalId:string; guard:string; guardHash:string; canApprove:boolean }) {
  const { identity, runtime, sessionState, providerState, protectedFetch } = useLiveSession();
  const [context, setContext] = useState<Context | null>(null);
  const [envelope, setEnvelope] = useState<string | null>(null);
  const [request, setRequest] = useState<UnsignedApprovalRequest | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [transactionHash, setTransactionHash] = useState("");
  const [receipt, setReceipt] = useState<{ status: string; currentlyEffective: boolean | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const account = identity?.account;
  const scope = account ? `orriv:live:approval:${guard.toLowerCase()}:${proposalId.toLowerCase()}:${account.toLowerCase()}` : null;
  const valid = !!account && !!runtime && sessionState?.kind === "authenticated" && providerState?.kind === "connected" && providerState.chainId === 9800 && providerState.account.toLowerCase() === account.toLowerCase();
  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => {
    generation.current++; setBusy(false); setContext(null); setEnvelope(null); setRequest(null); setMessage(null); setReceipt(null); setTransactionHash("");
    const refresh = () => { try { setPending(scope ? localStorage.getItem(scope) : null); } catch { setPending("unavailable"); } };
    refresh(); window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [scope, valid]);
  async function getContext(): Promise<Context> {
    const response = await protectedFetch("/workspace/approval-context", {method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:JSON.stringify({proposalId})});
    if (!response.ok || !account) throw new Error("Approval context unavailable");
    const body: unknown = await response.json();
    if (!isContext(body, guard, guardHash, account, proposalId)) throw new Error("This account cannot approve the current proposal.");
    return body;
  }
  async function review() {
    if (!valid) return; const token = ++generation.current; setBusy(true); setMessage(null);
    try { const next=await getContext(); if (generation.current === token) setContext(next); }
    catch { if (generation.current === token) setMessage("Approval is unavailable or the proposal is no longer eligible."); }
    finally { if (generation.current === token) setBusy(false); }
  }
  async function importFile(file: File | undefined) {
    if (!file || !context || !account || file.size > 16384) { setMessage("Choose a valid approval file."); return; }
    const token = ++generation.current; setBusy(true); setRequest(null); setEnvelope(null); setMessage(null);
    try { const text=await file.text(); const prepared=await parseAndValidateApprovalEnvelope(text,{guard,guardCodeHash:guardHash,proposalId,signer:account,approvalMessage:bytes(context.approvalMessage)}); if (generation.current === token) { setEnvelope(text); setRequest(prepared); } }
    catch { if (generation.current === token) setMessage("The approval file does not match this proposal and signer."); }
    finally { if (generation.current === token) setBusy(false); }
  }
  async function submit() {
    if (!valid || !account || !runtime || !scope || !request || !envelope || pending) return;
    const token=++generation.current; setBusy(true); setMessage(null);
    let attempted = false;
    try {
      if (!navigator.locks) throw new Error("Transaction coordination unavailable");
      await navigator.locks.request(scope, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error("Another approval is in progress");
      const existing = localStorage.getItem(scope);
      if (existing) { setPending(existing); throw new Error("Existing attempt requires reconciliation"); }
      const fresh=await getContext();
      const checked=await parseAndValidateApprovalEnvelope(envelope,{guard,guardCodeHash:guardHash,proposalId,signer:account,approvalMessage:bytes(fresh.approvalMessage)});
      const wallet=runtime.connection.getSnapshot();
      if (generation.current !== token || wallet.kind !== "connected" || wallet.account.toLowerCase() !== account.toLowerCase() || wallet.chainId !== 9800 || runtime.session.getSnapshot().kind !== "authenticated") throw new Error("Session changed");
      const calldataHash=await digest(checked.data);
      const currentWallet = runtime.connection.getSnapshot();
      if (generation.current !== token || currentWallet.kind !== "connected" || currentWallet.chainId !== 9800 || currentWallet.account.toLowerCase() !== account.toLowerCase() || runtime.session.getSnapshot().kind !== "authenticated") throw new Error("Session changed");
      // Record an unknown attempt before prompting. A reload cannot silently enable a duplicate.
      const attempt=JSON.stringify({status:"unknown",calldataHash,fingerprint:fresh.signer.fingerprint});
      localStorage.setItem(scope,attempt); setPending(attempt); attempted = true;
      const result=await runtime.provider.request({method:"eth_sendTransaction",params:[{from:account,to:checked.to,data:checked.data,value:"0x0"}]});
      if (!isHash(result)) throw new Error("Unknown transaction");
      const submitted=JSON.stringify({status:"submitted",transactionHash:result,calldataHash,fingerprint:fresh.signer.fingerprint});
      localStorage.setItem(scope,submitted);
      const after = runtime.connection.getSnapshot();
      if (generation.current === token && after.kind === "connected" && after.chainId === 9800 && after.account.toLowerCase() === account.toLowerCase() && runtime.session.getSnapshot().kind === "authenticated") {
        setPending(submitted); setEnvelope(null); setRequest(null); setMessage("Transaction submitted. Confirm its receipt and approval before retrying.");
      }
      });
    } catch (error) {
      if (attempted && typeof error === "object" && error !== null && "code" in error && error.code === 4001) { try { localStorage.removeItem(scope); if (generation.current === token) setPending(null); } catch {} if (generation.current === token) setMessage("Wallet request rejected."); }
      else if (generation.current === token) setMessage("The request could not be confirmed. Check the transaction before retrying.");
    } finally { if (generation.current === token) setBusy(false); }
  }
  async function checkReceipt() {
    if (!valid || !pending || !scope || !runtime || !account) return;
    const token = ++generation.current; setBusy(true); setMessage(null);
    try {
      const saved: unknown = JSON.parse(pending);
      if (!saved || typeof saved !== "object") throw new Error("Invalid attempt");
      const attempt = saved as Record<string, unknown>;
      const hash = typeof attempt.transactionHash === "string" ? attempt.transactionHash : transactionHash.trim();
      if (!isHash(hash) || !isHash(attempt.fingerprint) || typeof attempt.calldataHash !== "string" || !/^[0-9a-f]{64}$/i.test(attempt.calldataHash)) throw new Error("Invalid attempt");
      const response = await protectedFetch("/workspace/approval-receipt", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ proposalId, fingerprint: attempt.fingerprint, transactionHash: hash, calldataSha256: attempt.calldataHash }) });
      if (!response.ok) throw new Error("Receipt unavailable");
      const result: unknown = await response.json();
      if (!result || typeof result !== "object") throw new Error("Receipt unavailable");
      const evidence = result as Record<string, unknown>;
      if (!["unknown", "pending", "reverted", "confirmed", "readback_unavailable", "mismatch"].includes(String(evidence.status)) || !isHash(evidence.transactionHash) || evidence.transactionHash.toLowerCase() !== hash.toLowerCase() || !(evidence.currentlyEffective === null || typeof evidence.currentlyEffective === "boolean")) throw new Error("Receipt unavailable");
      const wallet = runtime.connection.getSnapshot();
      if (generation.current !== token || wallet.kind !== "connected" || wallet.chainId !== 9800 || wallet.account.toLowerCase() !== account.toLowerCase() || runtime.session.getSnapshot().kind !== "authenticated" || localStorage.getItem(scope) !== pending) return;
      const updated = JSON.stringify({ ...attempt, transactionHash: hash });
      localStorage.setItem(scope, updated); setPending(updated);
      setReceipt({ status: evidence.status as string, currentlyEffective: evidence.currentlyEffective as boolean | null });
    } catch { if (generation.current === token) setMessage("Could not verify this receipt. Keep the attempt and try again."); }
    finally { if (generation.current === token) setBusy(false); }
  }
  function clearReverted() {
    if (!valid || receipt?.status !== "reverted" || !scope || !pending) return;
    try { if (localStorage.getItem(scope) !== pending) { setReceipt(null); setMessage("The saved attempt changed. Check its receipt again."); return; } localStorage.removeItem(scope); setPending(null); setReceipt(null); setContext(null); setEnvelope(null); setRequest(null); }
    catch { setMessage("Could not clear the failed attempt."); }
  }
  if (!valid || (!pending && !canApprove)) return null;
  return <section><h2>Independent approval</h2>{pending ? <><p role="status">An approval transaction may have been submitted. Check its receipt before retrying.</p><label>Transaction hash <input value={transactionHash} onChange={event => setTransactionHash(event.target.value)} placeholder="0x…" /></label><button className="button secondary" type="button" disabled={busy} onClick={() => void checkReceipt()}>Check receipt</button>{receipt && <p role="status">{receipt.status === "confirmed" ? `Approval confirmed${receipt.currentlyEffective ? " and currently effective" : "; current effectiveness is not established"}.` : `Receipt status: ${receipt.status.replaceAll("_", " ")}.`}</p>}{receipt?.status === "reverted" && <button className="button secondary" type="button" onClick={clearReverted}>Clear failed attempt</button>}</> : !context ? <button className="button secondary" type="button" disabled={busy} onClick={() => void review()}>Review approval</button> : <><p>Review the exact message with your local signer, then import its approval file.</p><pre className="technical"><code>{new TextDecoder().decode(bytes(context.approvalMessage))}</code></pre><label>Approval file <input type="file" accept="application/json,.json" onChange={event => void importFile(event.currentTarget.files?.[0])} disabled={busy} /></label>{request && <button className="button" type="button" disabled={busy} onClick={() => void submit()}>Submit approval</button>}</>}{message && <p role="status">{message}</p>}</section>;
}
