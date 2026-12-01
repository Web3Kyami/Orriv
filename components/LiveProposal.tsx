"use client";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLiveSession } from "./ConnectSessionProvider";
import { OperationFieldsView, OperationReviewView } from "./OperationFormViews";
import { prepareProposeRequest, pauseAction, unpauseAction, setEntryAction, setThresholdAction, removeSignerAction, cancelAction, addSignerAction, replaceSignerAction, registerPauseTargetAction, registerRegistryTargetAction, type GuardAction, type ThresholdActionKind } from "../backend/chain/src/actions";
import type { LiveWorkspacePresentation } from "../frontend/live/workspace-presentation";
import { parseCandidateSigner, parseCandidateTarget, type CandidateSignerResult, type CandidateTargetResult } from "../frontend/live/candidate-inspection";

export function LiveProposal({ data, base }: { data: LiveWorkspacePresentation; base: string }) {
  const { identity, runtime, providerState, sessionState, protectedFetch } = useLiveSession();
  const [policyKind,setPolicyKind]=useState<ThresholdActionKind>("pause"); const [newThreshold,setNewThreshold]=useState(""); const [signer,setSigner]=useState(""); const [cancelId,setCancelId]=useState("");
  const [candidateAddress,setCandidateAddress]=useState(""); const [replaceFrom,setReplaceFrom]=useState(""); const [candidateTargetKind,setCandidateTargetKind]=useState<"pause"|"registry">("pause");
  const [targetId,setTargetId]=useState(""); const [kind,setKind]=useState(""); const [entry,setEntry]=useState(""); const [enabled,setEnabled]=useState(true); const [duration,setDuration]=useState("");
  const [review,setReview]=useState<{action:GuardAction;expiry:string;timestamp:string;evidence?:CandidateSignerResult|CandidateTargetResult}|null>(null); const [error,setError]=useState(""); const [busy,setBusy]=useState(false); const [pending,setPending]=useState<string|null>(null);
  const [receiptHash,setReceiptHash]=useState(""); const [receiptResult,setReceiptResult]=useState<{status:string;reason:string;proposalId?:string|null}|null>(null);
  const expiryRef=useRef<HTMLSelectElement>(null);
  const generation=useRef(0);
  const targets=data.targets.filter(target=>target.compatibilityAssurance === "caller-pinned-runtime-match");
  const target=targets.find(item=>item.id===targetId);
  const account=identity?.account;
  const scope=account ? `orriv:live:proposal:${data.workspace.address.toLowerCase()}:${account.toLowerCase()}` : "";
  const allowed=!!account && !!runtime && providerState?.kind === "connected" && providerState.chainId === 9800 && providerState.account.toLowerCase() === account.toLowerCase() && sessionState?.kind === "authenticated";
  useEffect(() => {
    generation.current++;
    setBusy(false); setReceiptResult(null); setReceiptHash("");
    try { setPending(scope ? localStorage.getItem(scope) : null); } catch { setPending("unavailable"); }
    return () => { generation.current++; };
  }, [scope, allowed]);
  async function createReview(event: FormEvent) {
    event.preventDefault(); setError("");
    if (!allowed || (!target && targetId!=="governance" && targetId!=="candidateTarget") || !duration || !kind) {setError("Choose a contract, function and expiry.");return;}
    const token=++generation.current;
    try {
      let evidence: CandidateSignerResult|CandidateTargetResult|undefined;
      let action = kind === "pause" && target ? pauseAction(target.id) : kind === "unpause" && target ? unpauseAction(target.id) : kind === "setEntry" && target ? setEntryAction(target.id,entry,enabled) : kind === "setThreshold" && targetId === "governance" ? setThresholdAction(policyKind,Number(newThreshold)) : kind === "removeSigner" && targetId === "governance" ? removeSignerAction(signer) : kind === "cancel" && targetId === "governance" ? cancelAction(cancelId) : null;
      if (kind === "addSigner" || kind === "replaceSigner") {
        if (!/^0x[0-9a-f]{40}$/i.test(candidateAddress) || (kind === "replaceSigner" && !/^0x[0-9a-f]{40}$/i.test(replaceFrom))) throw new Error("Invalid candidate address");
        const candidateResponse=await protectedFetch("/workspace/candidate-signer",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:JSON.stringify({candidateAddress,...(kind === "replaceSigner"?{currentSigner:replaceFrom}:{})})});
        if(!candidateResponse.ok) throw new Error("Candidate unavailable");
        evidence=parseCandidateSigner(await candidateResponse.json(),candidateAddress) ?? undefined;
        if(!evidence) throw new Error("Candidate response invalid");
        action=kind === "addSigner"?addSignerAction(evidence.address,evidence.keyFingerprint):replaceSignerAction(replaceFrom,evidence.address,evidence.keyFingerprint);
      } else if(kind === "registerTarget") {
        if (!/^0x[0-9a-f]{40}$/i.test(candidateAddress)) throw new Error("Invalid candidate address");
        const candidateResponse=await protectedFetch("/workspace/candidate-target",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:JSON.stringify({candidateAddress,kind:candidateTargetKind})});
        if(!candidateResponse.ok) throw new Error("Candidate unavailable");
        evidence=parseCandidateTarget(await candidateResponse.json(),candidateAddress,candidateTargetKind,data.workspace.address) ?? undefined;
        if(!evidence) throw new Error("Candidate response invalid");
        action=candidateTargetKind === "pause"?registerPauseTargetAction(evidence.address,evidence.runtimeCodeHash):registerRegistryTargetAction(evidence.address,evidence.runtimeCodeHash);
      }
      if (!action || (target?.kind === "pause" && kind === "setEntry") || (target?.kind === "registry" && kind !== "setEntry")) throw new Error("Invalid action");
      const response=await protectedFetch("/workspace/read",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:"{}"});
      if (!response.ok) throw new Error("Workspace unavailable");
      const body=await response.json() as {identity?:{address?:string;workspaceId?:string;chainId?:number};snapshot?:{block?:{timestamp?:string};guard?:{runtimeCodeHash?:string}}};
      if (body.identity?.address?.toLowerCase() !== account!.toLowerCase() || body.identity.workspaceId?.toLowerCase() !== data.workspace.address.toLowerCase() || body.identity.chainId !== 9800 || body.snapshot?.guard?.runtimeCodeHash?.toLowerCase() !== data.workspace.runtimeCodeHash.toLowerCase() || !/^(0|[1-9][0-9]*)$/.test(body.snapshot?.block?.timestamp ?? "")) throw new Error("Workspace changed");
      const timestamp=body.snapshot!.block!.timestamp!; const expiry=(BigInt(timestamp)+BigInt(duration)).toString();
      prepareProposeRequest(data.workspace.address,action,BigInt(expiry),BigInt(timestamp));
      if (generation.current===token) setReview({action,expiry,timestamp,evidence});
    } catch {if (generation.current===token) setError("Check the selected action and account, then try again.");}
  }
  async function submit() {
    if (!review || !allowed || !account || !runtime || !scope || busy) return;
    const token=++generation.current; setBusy(true);setError(""); let attempted=false;
    try {
      if (!navigator.locks) throw new Error("Coordination unavailable");
      await navigator.locks.request(scope,{ifAvailable:true},async lock=>{
        if (!lock) throw new Error("Another proposal is in progress");
        const existing=localStorage.getItem(scope); if(existing){setPending(existing);throw new Error("Existing attempt");}
        const response=await protectedFetch("/workspace/proposal-prepare",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:JSON.stringify({action:review.action,expiry:review.expiry})});
        if (!response.ok) throw new Error("Proposal unavailable");
        const body=await response.json() as {chainId?:unknown;to?:unknown;value?:unknown;data?:unknown};
        const expected=prepareProposeRequest(data.workspace.address,review.action,BigInt(review.expiry),BigInt(review.timestamp));
        if (body.chainId!==9800 || typeof body.to!=="string" || body.to.toLowerCase()!==expected.to.toLowerCase() || body.value!=="0" || typeof body.data!=="string" || body.data.toLowerCase()!==expected.data.toLowerCase()) throw new Error("Proposal changed");
        const wallet=runtime.connection.getSnapshot();
        if (generation.current!==token || wallet.kind!=="connected" || wallet.account.toLowerCase()!==account.toLowerCase() || wallet.chainId!==9800 || runtime.session.getSnapshot().kind!=="authenticated") throw new Error("Session changed");
        const bytes=Uint8Array.from(expected.data.slice(2).match(/../g)??[],part=>parseInt(part,16)); const buffer=new ArrayBuffer(bytes.length);new Uint8Array(buffer).set(bytes);
        const calldataHash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",buffer)),v=>v.toString(16).padStart(2,"0")).join("");
        const latest=runtime.connection.getSnapshot(); if(generation.current!==token || latest.kind!=="connected" || latest.account.toLowerCase()!==account.toLowerCase() || latest.chainId!==9800 || runtime.session.getSnapshot().kind!=="authenticated") throw new Error("Session changed");
        const unknown=JSON.stringify({status:"unknown",calldataHash});localStorage.setItem(scope,unknown);setPending(unknown);attempted=true;
        const result=await runtime.provider.request({method:"eth_sendTransaction",params:[{from:account,to:expected.to,data:expected.data,value:"0x0"}]});
        if(typeof result!=="string" || !/^0x[0-9a-f]{64}$/i.test(result)) throw new Error("Unknown transaction");
        const submitted=JSON.stringify({status:"submitted",transactionHash:result,calldataHash});localStorage.setItem(scope,submitted);
        const after=runtime.connection.getSnapshot(); if(generation.current===token && after.kind==="connected" && after.account.toLowerCase()===account.toLowerCase() && after.chainId===9800 && runtime.session.getSnapshot().kind==="authenticated"){setPending(submitted);setReview(null);}
      });
    } catch (e) {
      if(attempted && typeof e==="object" && e!==null && "code" in e && e.code===4001){try{localStorage.removeItem(scope);if(generation.current===token)setPending(null)}catch{}if(generation.current===token)setError("Wallet request rejected.");}
      else if(generation.current===token)setError("Could not confirm the request. Check any existing transaction before retrying.");
    } finally {if(generation.current===token)setBusy(false);}
  }
  async function checkReceipt() {
    if (!allowed || !runtime || !account || !scope || !pending || busy) return;
    const token=++generation.current; setBusy(true); setError(""); setReceiptResult(null);
    try {
      const saved=JSON.parse(pending) as {transactionHash?:unknown;calldataHash?:unknown};
      const hash=receiptHash || (typeof saved.transactionHash === "string" ? saved.transactionHash : "");
      if (!/^0x[0-9a-f]{64}$/i.test(hash) || typeof saved.calldataHash !== "string" || !/^[0-9a-f]{64}$/i.test(saved.calldataHash)) throw new Error("Invalid transaction hash");
      const response=await protectedFetch("/workspace/proposal-receipt",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json"},body:JSON.stringify({transactionHash:hash,calldataSha256:saved.calldataHash})});
      if (!response.ok) throw new Error("Receipt unavailable");
      const result=await response.json() as {status?:unknown;reason?:unknown;proposalId?:unknown};
      const wallet=runtime.connection.getSnapshot();
      if (generation.current!==token || wallet.kind!=="connected" || wallet.account.toLowerCase()!==account.toLowerCase() || wallet.chainId!==9800 || runtime.session.getSnapshot().kind!=="authenticated") return;
      if (typeof result.status!=="string" || typeof result.reason!=="string") throw new Error("Invalid receipt response");
      setReceiptResult({status:result.status,reason:result.reason,proposalId:typeof result.proposalId==="string"?result.proposalId:null});
    } catch { if(generation.current===token)setError("Receipt unavailable. Keep this attempt and check again later."); }
    finally {if(generation.current===token)setBusy(false);}
  }
  function clearResolvedAttempt() {
    if (!allowed || !scope || !pending || !receiptResult || !["confirmed","reverted"].includes(receiptResult.status)) return;
    try { if (localStorage.getItem(scope) !== pending) { setError("The saved attempt changed. Check its receipt again."); setReceiptResult(null); return; } localStorage.removeItem(scope); setPending(null); setReview(null); setReceiptResult(null); setReceiptHash(""); }
    catch { setError("Could not clear the saved attempt."); }
  }
  const saved=pending;
  const threshold=targetId==="governance"||targetId==="candidateTarget"?data.policy.governance:kind==="pause"?data.policy.pause:kind==="unpause"?data.policy.unpause:data.policy.registry;
  const actionLabel: Record<string,string> = {pause:"Pause",unpause:"Unpause",setEntry:"Update registry entry",setThreshold:"Change threshold",removeSigner:"Remove signer",cancel:"Cancel operation",addSigner:"Add signer",replaceSigner:"Replace signer",registerTarget:"Register target"};
  const shortAddress=(value:string)=>/^0x[0-9a-f]{40}$/i.test(value)?`${value.slice(0,8)}…${value.slice(-6)}`:value;
  const argumentsSummary=kind==="setEntry"?`${entry || "Account required"} · ${enabled?"enabled":"disabled"}`:kind==="setThreshold"?`${policyKind}: ${newThreshold || "threshold required"}`:kind==="removeSigner"?(signer || "Signer required"):kind==="cancel"?(cancelId || "Operation ID required"):kind==="addSigner"||kind==="replaceSigner"?(candidateAddress?shortAddress(candidateAddress):"Candidate address required"):kind==="registerTarget"?`${candidateTargetKind}: ${candidateAddress?shortAddress(candidateAddress):"Target address required"}`:"None";
  const evidenceRows=review?.evidence?.kind==="signer"?[{label:"Candidate",value:review.evidence.address},{label:"Key fingerprint",value:review.evidence.keyFingerprint},{label:"Eligibility",value:"ML-DSA-87 · possession proven"},{label:"Inspected block",value:`${review.evidence.block.number} · ${review.evidence.block.hash}`}]:review?.evidence?.kind==="target"?[{label:"Candidate",value:review.evidence.address},{label:"Target type",value:review.evidence.targetKind},{label:"Verified runtime hash",value:review.evidence.runtimeCodeHash},{label:"Guard",value:review.evidence.guard},{label:"Inspected block",value:`${review.evidence.block.number} · ${review.evidence.block.hash}`}]:[];
  return <><Link className="text-link back-link" href={`${base}/operations`}>Back to operations</Link><div className="task-title"><h1>{saved?"Transaction status":review?"Review operation":"New operation"}</h1></div>{saved ? <div className="live-proposal"><p role="status">A proposal transaction may have been submitted. Check its receipt before creating another.</p><label>Transaction hash <input value={receiptHash} onChange={event=>setReceiptHash(event.target.value)} placeholder="Use the saved hash or enter one" /></label><button className="button secondary" type="button" disabled={busy} onClick={()=>void checkReceipt()}>Check receipt</button>{receiptResult && <p role="status">{receiptResult.reason}{receiptResult.proposalId && <> Operation: {receiptResult.proposalId}</>}</p>}{receiptResult && ["confirmed","reverted"].includes(receiptResult.status) && <button className="button" type="button" onClick={clearResolvedAttempt}>Clear resolved attempt</button>}{error && <p className="red" role="alert">{error}</p>}</div> : review ? <OperationReviewView rows={[{label:"Contract",value:targetId==="governance"?"Workspace governance":targetId==="candidateTarget"?"Candidate registration":target?.name??""},{label:"Function",value:actionLabel[kind] ?? kind},{label:"Arguments",value:argumentsSummary},...evidenceRows,{label:"Expiry (Unix seconds)",value:review.expiry},{label:"Approvals",value:`${threshold} required`}]} technical={<p className="guide-line">Preparation will recheck candidate eligibility and the inspected fingerprint or runtime hash.</p>} actions={<><button className="button" type="button" disabled={busy} onClick={()=>void submit()}>Submit operation</button><button className="button secondary" type="button" disabled={busy} onClick={()=>setReview(null)}>Back</button></>} /> : <OperationFieldsView contract={targetId} contracts={[{value:"",label:"Select contract"},...targets.map(item=>({value:item.id,label:item.name})),{value:"candidateTarget",label:"Register verified target"},{value:"governance",label:"Workspace governance"}]} operation={kind} operations={[{value:"",label:"Select function"},...(target?.kind==="pause"?[{value:"pause",label:"Pause"},{value:"unpause",label:"Unpause"}]:target?.kind==="registry"?[{value:"setEntry",label:"Update registry entry"}]:targetId==="governance"?[{value:"setThreshold",label:"Change threshold"},{value:"removeSigner",label:"Remove signer"},{value:"cancel",label:"Cancel operation"},{value:"addSigner",label:"Add signer"},{value:"replaceSigner",label:"Replace signer"}]:targetId==="candidateTarget"?[{value:"registerTarget",label:"Register target"}]:[])]} expiry={duration} expiryOptions={[{value:"",label:"Select expiry"},{value:"86400",label:"1 day"},{value:"604800",label:"7 days"}]} expiryRef={expiryRef} expiryError={error} extraFields={kind==="setEntry"?<><label>Account <input value={entry} onChange={event=>setEntry(event.target.value)} /></label><label><input type="checkbox" checked={enabled} onChange={event=>setEnabled(event.target.checked)} /> Enable entry</label></>:kind==="setThreshold"?<><label>Policy <select value={policyKind} onChange={event=>setPolicyKind(event.target.value as ThresholdActionKind)}><option value="pause">Pause</option><option value="unpause">Unpause</option><option value="registry">Registry</option><option value="governance">Governance</option></select></label><label>New threshold <input type="number" min="1" max={data.signers.length} value={newThreshold} onChange={event=>setNewThreshold(event.target.value)} /></label></>:kind==="removeSigner"?<label>Signer <select value={signer} onChange={event=>setSigner(event.target.value)}><option value="">Select signer</option>{data.signers.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label>:kind==="cancel"?<label>Operation ID <input value={cancelId} onChange={event=>setCancelId(event.target.value)} /></label>:kind==="addSigner"||kind==="replaceSigner"||kind==="registerTarget"?<><label>Candidate address <input autoComplete="off" spellCheck={false} inputMode="text" value={candidateAddress} onChange={event=>setCandidateAddress(event.target.value)} placeholder="0x…" /></label>{kind==="replaceSigner"&&<label>Signer to replace <select value={replaceFrom} onChange={event=>setReplaceFrom(event.target.value)}><option value="">Select signer</option>{data.signers.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label>}{kind==="registerTarget"&&<label>Target type <select value={candidateTargetKind} onChange={event=>setCandidateTargetKind(event.target.value as "pause"|"registry")}><option value="pause">Pause</option><option value="registry">Registry</option></select></label>}</>:undefined} argumentsSummary={argumentsSummary} approvalsSummary={`${threshold} approvals required`} policySummary={`${threshold} approvals required`} currentState={targetId==="governance"?`Governance threshold: ${data.policy.governance}`:target?.state?.label??"Not verified"} currentStateTone={target?.state?.tone==="green"?"green":target?.state?.tone==="amber"?"amber":"muted"} requestedState={kind==="pause"?"Paused":kind==="unpause"?"Active":kind==="setEntry"?(enabled?"Enabled":"Disabled"):targetId==="governance"?argumentsSummary:"Not selected"} actions={<><button className="button" type="submit" disabled={busy}>Review operation</button><Link className="button secondary" href={`${base}/operations`}>Cancel</Link></>} onContractChange={v=>{setTargetId(v);setKind("");setReview(null)}} onOperationChange={v=>{setKind(v);setReview(null)}} onExpiryChange={setDuration} onSubmit={event=>void createReview(event)} onChange={()=>{generation.current++;setReview(null);setError("")}} />}{error&&!saved&&<p className="red" role="alert">{error}</p>}</>;
}
