"use client";
import { useEffect, useRef, useState } from "react";
import { useLiveSession } from "./ConnectSessionProvider";
import { prepareExecuteRequest } from "../backend/chain/src/actions";

const isHash = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
export function LiveExecution({ guard, executor, proposalId, canExecute }: { guard: string; executor: string; proposalId: string; canExecute: boolean }) {
  const { identity, runtime, providerState, sessionState, protectedFetch } = useLiveSession();
  const account=identity?.account;
  const allowed=!!account && account.toLowerCase()===executor.toLowerCase() && !!runtime && providerState?.kind==="connected" && providerState.chainId===9800 && providerState.account.toLowerCase()===account.toLowerCase() && sessionState?.kind==="authenticated";
  const scope=account ? `orriv:live:execution:${guard.toLowerCase()}:${proposalId.toLowerCase()}:${account.toLowerCase()}` : "";
  const [pending,setPending]=useState<string|null>(null);const [hash,setHash]=useState("");const [status,setStatus]=useState<string|null>(null);const [details,setDetails]=useState("");const [busy,setBusy]=useState(false);const [error,setError]=useState("");const generation=useRef(0);
  const [windowStatus,setWindowStatus]=useState<string|null>(null);
  useEffect(()=>{generation.current++;setBusy(false);const refresh=()=>{try{setPending(scope?localStorage.getItem(scope):null)}catch{setPending("unavailable")}};refresh();setStatus(null);setDetails("");setHash("");setWindowStatus(null);window.addEventListener("storage",refresh);return()=>{generation.current++;window.removeEventListener("storage",refresh)}},[scope,allowed]);
  async function submit(){
    if(!allowed||!account||!runtime||!scope||pending||busy)return;const token=++generation.current;setBusy(true);setError("");let attempted=false;
    try{
      if(!navigator.locks)throw new Error("Coordination unavailable");
      await navigator.locks.request(scope,{ifAvailable:true},async lock=>{
        if(!lock)throw new Error("Execution in progress");const existing=localStorage.getItem(scope);if(existing){setPending(existing);throw new Error("Existing attempt")}
        const response=await protectedFetch("/workspace/execution-prepare",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:JSON.stringify({proposalId})});if(!response.ok)throw new Error("Execution unavailable");
        const body=await response.json() as {chainId?:unknown;to?:unknown;value?:unknown;data?:unknown};const expected=prepareExecuteRequest(guard,proposalId);
        if(body.chainId!==9800||typeof body.to!=="string"||body.to.toLowerCase()!==guard.toLowerCase()||body.value!=="0"||typeof body.data!=="string"||body.data.toLowerCase()!==expected.data.toLowerCase())throw new Error("Execution changed");
        const wallet=runtime.connection.getSnapshot();if(generation.current!==token||wallet.kind!=="connected"||wallet.chainId!==9800||wallet.account.toLowerCase()!==account.toLowerCase()||runtime.session.getSnapshot().kind!=="authenticated")throw new Error("Session changed");
        const attempt=JSON.stringify({status:"unknown"});localStorage.setItem(scope,attempt);setPending(attempt);attempted=true;
        const result=await runtime.provider.request({method:"eth_sendTransaction",params:[{from:account,to:guard,data:expected.data,value:"0x0"}]});if(!isHash(result))throw new Error("Unknown transaction");
        const saved=JSON.stringify({status:"submitted",transactionHash:result});localStorage.setItem(scope,saved);
        const after=runtime.connection.getSnapshot();if(generation.current===token&&after.kind==="connected"&&after.chainId===9800&&after.account.toLowerCase()===account.toLowerCase()&&runtime.session.getSnapshot().kind==="authenticated")setPending(saved);
      });
    }catch(e){if(attempted&&typeof e==="object"&&e!==null&&"code" in e&&e.code===4001){try{localStorage.removeItem(scope);if(generation.current===token)setPending(null)}catch{}if(generation.current===token)setError("Wallet request rejected.")}else if(generation.current===token)setError("Could not confirm the request. Check any existing transaction before retrying.")}
    finally{if(generation.current===token)setBusy(false)}
  }
  async function check(){
    if(!allowed||!pending||!runtime||!account)return;const token=++generation.current;setBusy(true);setError("");
    try{const saved=JSON.parse(pending) as {transactionHash?:unknown};const transactionHash=typeof saved.transactionHash==="string"?saved.transactionHash:hash.trim();if(!isHash(transactionHash))throw new Error("Invalid hash");
      const response=await protectedFetch("/workspace/execution-receipt",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:JSON.stringify({proposalId,transactionHash})});if(!response.ok)throw new Error("Receipt unavailable");const evidence=await response.json() as {status?:unknown;transactionHash?:unknown;observedPostcondition?:unknown};
      if(!["unknown","pending","reverted","confirmed","readback_unavailable","mismatch"].includes(String(evidence.status))||!isHash(evidence.transactionHash)||evidence.transactionHash.toLowerCase()!==transactionHash.toLowerCase())throw new Error("Invalid evidence");
      const wallet=runtime.connection.getSnapshot();if(generation.current!==token||wallet.kind!=="connected"||wallet.chainId!==9800||wallet.account.toLowerCase()!==account.toLowerCase()||runtime.session.getSnapshot().kind!=="authenticated"||localStorage.getItem(scope)!==pending)return;const next=JSON.stringify({status:"submitted",transactionHash});localStorage.setItem(scope,next);setPending(next);setStatus(evidence.status as string);setDetails(evidence.status==="confirmed"?JSON.stringify(evidence.observedPostcondition??{},null,2):"");
    }catch{if(generation.current===token)setError("Could not verify this receipt. Keep the attempt and try again.")}
    finally{if(generation.current===token)setBusy(false)}
  }
  function clearReverted(){if(!allowed||!pending||status!=="reverted")return;try{if(localStorage.getItem(scope)!==pending){setStatus(null);setError("The saved attempt changed. Check its receipt again.");return}localStorage.removeItem(scope);setPending(null);setStatus(null)}catch{setError("Could not clear the failed attempt.")}}
  async function checkWindow(){
    if(!allowed||!account)return;const token=++generation.current;setBusy(true);setWindowStatus(null);
    try{const response=await protectedFetch("/workspace/window-status",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:"{}"});if(!response.ok)throw new Error("Unavailable");
      const w=await response.json() as {evmAddress?:unknown;found?:unknown;live?:unknown;nativeOnly?:unknown;allowedTargets?:unknown;remainingTransactions?:unknown};
      if(typeof w.evmAddress!=="string"||w.evmAddress.toLowerCase()!==account.toLowerCase()||typeof w.found!=="boolean"||typeof w.live!=="boolean")throw new Error("Invalid window");
      let text:string;if(!w.found||!w.live)text="No active window was found. Check the QoreX transaction prompt or open an EVM authorization window for this guard, then check again.";
      else if(w.nativeOnly===true)text="The active window is restricted to the native lane.";
      else if(!Array.isArray(w.allowedTargets)||typeof w.remainingTransactions!=="string")text="The active window scope could not be verified.";
      else if(w.allowedTargets.some(v=>typeof v==="string"&&v.toLowerCase()===guard.toLowerCase()))text=`A live window lists this guard, with ${w.remainingTransactions} transactions remaining. Fees and later changes still affect admission.`;
      else if(w.allowedTargets.length===0)text="The active window is not scoped to a specific target.";
      else text="The active window does not list this guard.";
      if(generation.current===token)setWindowStatus(text);
    }catch{if(generation.current===token)setWindowStatus("Window status could not be verified.")}
    finally{if(generation.current===token)setBusy(false)}
  }
  if(!allowed || (!pending && !canExecute))return null;
  return <section><h2>Execution</h2><p>Quorum and the Diana authorization window are separate. Your wallet must authorize this transaction for the guard.</p><button className="button secondary" type="button" disabled={busy} onClick={()=>void checkWindow()}>Check window</button>{windowStatus&&<p role="status">{windowStatus}</p>}{pending?<><p role="status">An execution may have been submitted. Check its receipt and target state before retrying.</p><label>Transaction hash <input value={hash} onChange={event=>setHash(event.target.value)} placeholder="0x…" /></label><button className="button secondary" type="button" disabled={busy} onClick={()=>void check()}>Check receipt and target</button>{status&&<p role="status">{status==="confirmed"?"Execution and target state confirmed.":`Receipt status: ${status.replaceAll("_"," ")}.`}</p>}{details&&<pre className="technical"><code>{details}</code></pre>}{status==="reverted"&&<button className="button secondary" type="button" onClick={clearReverted}>Clear failed attempt</button>}</>:<button className="button" type="button" disabled={busy} onClick={()=>void submit()}>Execute operation</button>}{error&&<p role="alert">{error}</p>}</section>;
}
