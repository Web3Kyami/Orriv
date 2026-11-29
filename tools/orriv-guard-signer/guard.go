package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"reflect"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	qoresign "github.com/qorechain/qoresign/go"
)

type guardPins struct {
	CodeHash [32]byte
	Artifact string
	Pause    targetPin
	Registry targetPin
}

type targetPin struct {
	CodeHash [32]byte
	Artifact string
}

type targetEvidence struct {
	Address    string
	Kind       string
	CodeHash   string
	Registered bool
	Guard      string
	Readback   string
	Desired    string
}

type guardProposal struct {
	Proposer   string
	Nonce      uint64
	Expiry     uint64
	Epoch      uint64
	Approvals  uint8
	Required   uint8
	Status     uint8
	ActionWord [11][32]byte
}

type guardReview struct {
	Guard          string
	ProposalID     [32]byte
	Signer         string
	CodeHash       string
	MessageHash    string
	ChainTime      uint64
	Proposal       guardProposal
	Workspace      string
	Executor       string
	Fields         map[string]string
	Message        []byte
	Status         keyStatus
	ValidApprovals uint8
	TargetEvidence *targetEvidence
	Victim         *victimEvidence
	Candidate      *candidateEvidence
}

type victimEvidence struct {
	ProposalID   string
	Proposer     string
	Nonce        uint64
	Expiry       uint64
	Epoch        uint64
	Status       string
	ActionFields map[string]string
}
type candidateEvidence struct {
	Address     string
	Fingerprint string
	Role        string
}

type guardApprovalEnvelope struct {
	Format               string `json:"format"`
	Chain                string `json:"chain"`
	ChainID              uint64 `json:"chainId"`
	Guard                string `json:"guard"`
	ProposalID           string `json:"proposalId"`
	Signer               string `json:"signer"`
	GuardCodeHash        string `json:"guardCodeHash"`
	Target               string `json:"target,omitempty"`
	TargetCodeHash       string `json:"targetCodeHash,omitempty"`
	TargetGuard          string `json:"targetGuard,omitempty"`
	TargetRegistered     *bool  `json:"targetRegistered,omitempty"`
	TargetReadback       string `json:"targetReadback,omitempty"`
	TargetDesired        string `json:"targetDesired,omitempty"`
	VictimProposalID     string `json:"victimProposalId,omitempty"`
	VictimProposer       string `json:"victimProposer,omitempty"`
	VictimStatus         string `json:"victimStatus,omitempty"`
	Candidate            string `json:"candidate,omitempty"`
	CandidateRole        string `json:"candidateRole,omitempty"`
	CandidateFingerprint string `json:"candidateFingerprint,omitempty"`
	MessageSHA256        string `json:"messageSha256"`
	SignatureSHA256      string `json:"signatureSha256"`
	SignatureBytes       int    `json:"signatureBytes"`
	Calldata             string `json:"calldata"`
}

const maxGuardSigners = 16

func runGuard(opt options, chain rpc, input io.Reader, output io.Writer,
	readKey func(string) ([]byte, error), sign func([]byte, []byte) ([]byte, error),
	verifyLocal func([]byte, []byte, []byte) bool) error {
	guard, err := normalizeAddress(opt.GuardAddress)
	if err != nil {
		return errors.New("-guard must be a 20-byte 0x address")
	}
	id, err := parseBytes32(opt.ProposalID)
	if err != nil {
		return errors.New("-proposal-id must be a 32-byte 0x-prefixed hex value")
	}
	signer, err := normalizeAddress(opt.Signer)
	if err != nil {
		return errors.New("-signer must be a 20-byte 0x address")
	}
	if strings.TrimSpace(opt.KeyFile) == "" || strings.TrimSpace(opt.OutputPath) == "" {
		return errors.New("-key-file and -out are required")
	}
	codeHash, err := parseBytes32(opt.GuardCodeHash)
	if err != nil {
		return errors.New("-guard-code-hash must be an independently obtained 32-byte 0x-prefixed keccak256 pin")
	}
	if strings.TrimSpace(opt.GuardArtifact) == "" {
		return errors.New("-guard-artifact is required")
	}
	pausePin, err := optionalTargetPin(opt.PauseTargetCodeHash, opt.PauseTargetArtifact)
	if err != nil {
		return errors.New("-pause-target-code-hash must be a 32-byte 0x-prefixed runtime hash")
	}
	registryPin, err := optionalTargetPin(opt.RegistryTargetCodeHash, opt.RegistryTargetArtifact)
	if err != nil {
		return errors.New("-registry-target-code-hash must be a 32-byte 0x-prefixed runtime hash")
	}
	if _, err := os.Lstat(opt.OutputPath); err == nil {
		return errors.New("-out must name a new file; existing paths are never replaced")
	} else if !os.IsNotExist(err) {
		return errors.New("cannot inspect -out path safely")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	pins := guardPins{CodeHash: codeHash, Artifact: opt.GuardArtifact, Pause: pausePin, Registry: registryPin}
	r, err := prepareGuardReview(ctx, chain, guard, id, signer, pins)
	if err != nil {
		return err
	}
	if err := printGuardReview(output, r); err != nil {
		return err
	}
	interactive := isTerminal(input) && isTerminalOutput(output)
	acceptedReview, fresh, confirmed, err := confirmAndRefreshGuardReview(r, func() (guardReview, error) { return prepareGuardReview(ctx, chain, guard, id, signer, pins) }, input, output, interactive)
	if err != nil {
		return err
	}
	if !confirmed {
		return errors.New("signing was not confirmed; no key file was opened")
	}
	secret, err := secretAfterGuardReview(confirmed, acceptedReview, fresh, opt.KeyFile, readKey)
	if err != nil {
		return errors.New("local key file is unavailable, unsafe, or malformed")
	}
	defer zero(secret)
	signature, err := sign(secret, fresh.Message)
	if err != nil {
		zero(signature)
		return errors.New("local QoreSign signing failed")
	}
	defer zero(signature)
	if len(signature) != 4627 || !verifyLocal(fresh.Status.PublicKey, fresh.Message, signature) {
		return errors.New("local signing key does not match the selected registered account")
	}
	valid, err := verifyOnChain(ctx, chain, fresh.Status.PublicKey, signature, fresh.Message)
	if err != nil {
		return err
	}
	if !valid {
		return errors.New("Diana pqcVerify rejected the selected signature")
	}
	calldata := encodeApprovalCalldata(id, signer, signature)
	mh, sh := sha256.Sum256(fresh.Message), sha256.Sum256(signature)
	bundle := guardApprovalEnvelope{Format: "orriv-guard-approval-v1", Chain: chainName, ChainID: chainID,
		Guard: guard, ProposalID: "0x" + hex.EncodeToString(id[:]), Signer: signer,
		GuardCodeHash: fresh.CodeHash, MessageSHA256: hex.EncodeToString(mh[:]),
		SignatureSHA256: hex.EncodeToString(sh[:]), SignatureBytes: len(signature), Calldata: "0x" + hex.EncodeToString(calldata)}
	if fresh.TargetEvidence != nil {
		registered := fresh.TargetEvidence.Registered
		bundle.Target = fresh.TargetEvidence.Address
		bundle.TargetCodeHash = fresh.TargetEvidence.CodeHash
		bundle.TargetGuard = fresh.TargetEvidence.Guard
		bundle.TargetRegistered = &registered
		bundle.TargetReadback = fresh.TargetEvidence.Readback
		bundle.TargetDesired = fresh.TargetEvidence.Desired
	}
	if fresh.Victim != nil {
		bundle.VictimProposalID = fresh.Victim.ProposalID
		bundle.VictimProposer = fresh.Victim.Proposer
		bundle.VictimStatus = fresh.Victim.Status
	}
	if fresh.Candidate != nil {
		bundle.Candidate = fresh.Candidate.Address
		bundle.CandidateRole = fresh.Candidate.Role
		bundle.CandidateFingerprint = fresh.Candidate.Fingerprint
	}
	serialized, err := json.MarshalIndent(bundle, "", "  ")
	if err != nil {
		return errors.New("could not encode public approval envelope")
	}
	fileHash, err := write0600NoReplace(opt.OutputPath, append(serialized, '\n'))
	if err != nil {
		return errors.New("could not safely write public approval envelope")
	}
	_, err = fmt.Fprintf(output, "\nSignature verified locally and by Diana pqcVerify. One guard approval artifact written: %s (sha256 %s, mode 0600). No transaction was sent.\n", opt.OutputPath, fileHash)
	return err
}

func secretAfterGuardReview(confirmed bool, accepted, current guardReview, path string, readKey func(string) ([]byte, error)) ([]byte, error) {
	if !confirmed || !sameGuardReview(accepted, current) {
		return nil, errors.New("current reviewed guard state was not confirmed; no key file was opened")
	}
	return secretAfterConfirmation(true, path, readKey)
}

func confirmAndRefreshGuardReview(initial guardReview, load func() (guardReview, error), input io.Reader, output io.Writer, interactive bool) (accepted, current guardReview, confirmed bool, err error) {
	reader := bufio.NewReader(input)
	confirmed, err = confirm(reader, output, interactive)
	if err != nil || !confirmed {
		return guardReview{}, guardReview{}, false, err
	}
	fresh, err := load()
	if err != nil {
		return guardReview{}, guardReview{}, false, errors.New("guard proposal changed or became unavailable after review; no key file was opened")
	}
	if sameGuardReview(initial, fresh) {
		return initial, fresh, true, nil
	}
	if err := printGuardReview(output, fresh); err != nil {
		return guardReview{}, guardReview{}, false, err
	}
	confirmed, err = confirm(reader, output, interactive)
	if err != nil || !confirmed {
		return guardReview{}, guardReview{}, false, errors.New("updated signing review was not confirmed; no key file was opened")
	}
	latest, latestErr := load()
	if latestErr != nil || !sameGuardReview(fresh, latest) {
		return guardReview{}, guardReview{}, false, errors.New("guard state changed again after updated review; restart signing")
	}
	return latest, latest, true, nil
}

func prepareGuardReview(ctx context.Context, chain rpc, guard string, id [32]byte, signer string, pins guardPins) (guardReview, error) {
	var chainIDHex string
	if err := chain.Call(ctx, "eth_chainId", []any{}, &chainIDHex); err != nil {
		return guardReview{}, errors.New("cannot verify Diana chain id")
	}
	idNum, ok := new(big.Int).SetString(strings.TrimPrefix(chainIDHex, "0x"), 16)
	if !ok || !strings.HasPrefix(chainIDHex, "0x") || !idNum.IsUint64() || idNum.Uint64() != chainID {
		return guardReview{}, errors.New("RPC chain id is not Diana EVM 9800")
	}
	code, err := readRuntimeCode(ctx, chain, guard)
	if err != nil {
		return guardReview{}, errors.New("guard has no deployed code on Diana")
	}
	executor, err := guardAddress(ctx, chain, guard, "authorizedExecutor()")
	if err != nil {
		return guardReview{}, errors.New("cannot read guard executor")
	}
	codeHash, err := verifyPinnedRuntime(code, pins.Artifact, pins.CodeHash, map[string]bool{executor: true}, false)
	if err != nil {
		return guardReview{}, fmt.Errorf("guard runtime did not match pinned artifact: %w", err)
	}
	if err := validateGuardArtifactABI(pins.Artifact); err != nil {
		return guardReview{}, err
	}
	workspace, err := guardString(ctx, chain, guard, "workspaceName()")
	if err != nil {
		return guardReview{}, errors.New("cannot read workspace name")
	}
	p, err := readGuardProposal(ctx, chain, guard, id)
	if err != nil {
		return guardReview{}, errors.New("proposal getter returned malformed or unavailable state")
	}
	status, err := guardUint(ctx, chain, guard, "proposalStatus(bytes32)", id[:], 8)
	if err != nil || status != 1 || uint64(p.Status) != status {
		return guardReview{}, errors.New("proposal is not pending")
	}
	if p.Required == 0 || p.Approvals > maxGuardSigners || p.Required > maxGuardSigners {
		return guardReview{}, errors.New("proposal quorum fields are inconsistent")
	}
	if p.Epoch != mustGuardUint(ctx, chain, guard, "policyEpoch()", 64) {
		return guardReview{}, errors.New("proposal policy epoch is stale")
	}
	now, err := readLatestTimestamp(ctx, chain)
	if err != nil || now > p.Expiry {
		return guardReview{}, errors.New("proposal expired or current chain time unavailable")
	}
	member, eligible, fp, err := guardSignerEligibility(ctx, chain, guard, signer)
	if err != nil || !member || !eligible {
		return guardReview{}, errors.New("selected account is not a current eligible OrrivGuard signer")
	}
	ks, err := readKeyStatus(ctx, chain, signer)
	if err != nil || !ks.Registered || !ks.PossessionProven || ks.AlgorithmID != 1 || len(ks.PublicKey) != 2592 {
		return guardReview{}, errors.New("selected account is not a current possession-proven ML-DSA-87 signer")
	}
	if keccak(ks.PublicKey) != fp {
		return guardReview{}, errors.New("registry status and guard signer fingerprint disagree")
	}
	currentFingerprint, err := guardFingerprint(ctx, chain, guard, id, signer)
	if err != nil {
		return guardReview{}, errors.New("cannot read existing approval fingerprint")
	}
	if currentFingerprint != ([32]byte{}) {
		return guardReview{}, errors.New("selected signer already approved this proposal")
	}
	validApprovals, err := validateGuardExistingApprovals(ctx, chain, guard, id, fp)
	if err != nil {
		return guardReview{}, err
	}
	message, err := readGuardApprovalMessage(ctx, chain, guard, id, signer)
	if err != nil {
		return guardReview{}, errors.New("cannot read exact live approvalMessage(proposalId, signer)")
	}
	fields, err := parseGuardMessage(message)
	if err != nil {
		return guardReview{}, errors.New("live approvalMessage is not the supported exact QoreSign envelope")
	}
	checks := map[string]string{"chain": "qorechain-diana", "evm_chain_id": "9800", "workspace_utf8_hex": "0x" + hex.EncodeToString([]byte(workspace)), "workspace_id": guard, "guard": guard, "executor": executor, "proposal": "0x" + hex.EncodeToString(id[:]), "proposer": p.Proposer, "approved_by": signer, "key_fingerprint": "0x" + hex.EncodeToString(fp[:]), "policy_epoch": strconvU64(p.Epoch), "nonce": strconvU64(p.Nonce), "expiry_unix": strconvU64(p.Expiry)}
	for k, want := range checks {
		if fields[k] != want {
			return guardReview{}, fmt.Errorf("live message %s differs from live guard state", k)
		}
	}
	if err := checkGuardActionFields(fields, p.ActionWord); err != nil {
		return guardReview{}, err
	}
	kind, _ := uintWord(p.ActionWord[0][:], 8)
	var targetReview *targetEvidence
	if kind <= 4 {
		targetReview, err = inspectGuardActionTarget(ctx, chain, guard, kind, p.ActionWord, pins)
		if err != nil {
			return guardReview{}, err
		}
	}
	var victim *victimEvidence
	if kind == 9 {
		victim, err = inspectCancelVictim(ctx, chain, guard, p.ActionWord)
		if err != nil {
			return guardReview{}, err
		}
	}
	var candidate *candidateEvidence
	if kind == 6 || kind == 8 {
		candidate, err = inspectSignerCandidate(ctx, chain, guard, kind, p.ActionWord)
		if err != nil {
			return guardReview{}, err
		}
	}
	if makeGuardProposalID(guard, p) != id {
		return guardReview{}, errors.New("proposal id does not match live proposal tuple")
	}
	return guardReview{Guard: guard, ProposalID: id, Signer: signer, CodeHash: "0x" + hex.EncodeToString(codeHash[:]), MessageHash: fmt.Sprintf("0x%x", sha256.Sum256(message)), ChainTime: now, Proposal: p, Workspace: workspace, Executor: executor, Fields: fields, Message: message, Status: ks, ValidApprovals: validApprovals, TargetEvidence: targetReview, Victim: victim, Candidate: candidate}, nil
}

func optionalTargetPin(hashText, artifact string) (targetPin, error) {
	p := targetPin{Artifact: artifact}
	if strings.TrimSpace(hashText) == "" {
		return p, nil
	}
	h, err := parseBytes32(hashText)
	if err != nil {
		return targetPin{}, err
	}
	p.CodeHash = h
	return p, nil
}

func readGuardProposal(ctx context.Context, chain rpc, guard string, id [32]byte) (guardProposal, error) {
	data := append(selector("proposal(bytes32)"), id[:]...)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
	if err != nil {
		return guardProposal{}, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 18*32 {
		return guardProposal{}, errors.New("wrong proposal tuple length")
	}
	word := func(i int) []byte { return raw[i*32 : (i+1)*32] }
	proposer, err := wordAddress(word(0))
	if err != nil {
		return guardProposal{}, err
	}
	nonce, err := uintWord(word(1), 64)
	if err != nil {
		return guardProposal{}, err
	}
	expiry, err := uintWord(word(2), 64)
	if err != nil {
		return guardProposal{}, err
	}
	epoch, err := uintWord(word(3), 64)
	if err != nil {
		return guardProposal{}, err
	}
	approvals, err := uintWord(word(4), 8)
	if err != nil {
		return guardProposal{}, err
	}
	required, err := uintWord(word(5), 8)
	if err != nil {
		return guardProposal{}, err
	}
	status, err := uintWord(word(6), 8)
	if err != nil {
		return guardProposal{}, err
	}
	if status == 0 || status > 3 || approvals > 255 || required > 255 {
		return guardProposal{}, errors.New("invalid proposal status or counters")
	}
	p := guardProposal{Proposer: proposer, Nonce: nonce, Expiry: expiry, Epoch: epoch, Approvals: uint8(approvals), Required: uint8(required), Status: uint8(status)}
	for i := range p.ActionWord {
		copy(p.ActionWord[i][:], word(7+i))
	}
	return p, nil
}

func readGuardApprovalMessage(ctx context.Context, chain rpc, guard string, id [32]byte, signer string) ([]byte, error) {
	data := append(selector("approvalMessage(bytes32,address)"), id[:]...)
	data = append(data, addressWord(signer)...)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
	if err != nil {
		return nil, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil {
		return nil, err
	}
	return decodeABIBytes(raw)
}

func parseGuardMessage(message []byte) (map[string]string, error) {
	if !bytes.HasPrefix(message, []byte(messagePrefix)) || len(message) > 4096 {
		return nil, errors.New("bad signing prefix/length")
	}
	payload := message[len(messagePrefix):]
	if !isPrintable(payload) {
		return nil, errors.New("nonprintable signing payload")
	}
	framed, err := qoreSignFrame(payload)
	if err != nil || !bytes.Equal(framed, message) {
		return nil, errors.New("QoreSign framing mismatch")
	}
	keys := []string{"workspace_utf8_hex", "workspace_id", "guard", "executor", "proposal", "proposer", "approved_by", "key_fingerprint", "policy_epoch", "kind", "target", "account", "flag", "threshold_kind", "threshold", "signer", "replacement", "cancel_proposal", "expected_key_fingerprint", "expected_target_codehash", "nonce", "expiry_unix"}
	lines := strings.Split(string(payload), "\n")
	if len(lines) != len(keys)+3 || lines[0] != "ORRIV_APPROVAL_V1" || lines[1] != "chain=qorechain-diana" || lines[2] != "evm_chain_id=9800" {
		return nil, errors.New("unknown or incomplete guard message format")
	}
	fields := map[string]string{"chain": "qorechain-diana", "evm_chain_id": "9800"}
	for i, key := range keys {
		prefix := key + "="
		line := lines[i+3]
		if !strings.HasPrefix(line, prefix) || len(line) == len(prefix) {
			return nil, errors.New("message fields missing, reordered, or empty")
		}
		fields[key] = strings.TrimPrefix(line, prefix)
	}
	workspaceBytes, err := parseWorkspaceHex(fields["workspace_utf8_hex"])
	if err != nil {
		return nil, err
	}
	fields["workspace"] = string(workspaceBytes)
	if _, err := normalizeAddress(fields["workspace_id"]); err != nil {
		return nil, err
	}
	if _, err := normalizeAddress(fields["guard"]); err != nil {
		return nil, err
	}
	if fields["workspace_id"] != fields["guard"] {
		return nil, errors.New("workspace id must equal guard address")
	}
	for _, k := range []string{"executor", "proposer", "approved_by", "target", "account", "signer", "replacement"} {
		if fields[k] != "0x0000000000000000000000000000000000000000" {
			if _, err := normalizeAddress(fields[k]); err != nil {
				return nil, fmt.Errorf("invalid %s", k)
			}
		}
	}
	for _, k := range []string{"proposal", "key_fingerprint", "cancel_proposal", "expected_key_fingerprint", "expected_target_codehash"} {
		if _, err := parseBytes32(fields[k]); err != nil {
			return nil, fmt.Errorf("invalid %s", k)
		}
	}
	for _, k := range []string{"policy_epoch", "threshold_kind", "threshold", "nonce", "expiry_unix"} {
		if _, err := parseCanonicalUint(fields[k], 64); err != nil {
			return nil, err
		}
	}
	if fields["flag"] != "true" && fields["flag"] != "false" {
		return nil, errors.New("invalid flag value")
	}
	return fields, nil
}

func checkGuardActionFields(fields map[string]string, words [11][32]byte) error {
	checks, err := guardActionFields(words)
	if err != nil {
		return err
	}
	for k, want := range checks {
		if fields[k] != want {
			return fmt.Errorf("approval message %s differs from decoded proposal action", k)
		}
	}
	return nil
}

func guardActionFields(words [11][32]byte) (map[string]string, error) {
	kind, err := uintWord(words[0][:], 8)
	if err != nil || kind > 9 {
		return nil, errors.New("unknown action kind")
	}
	target, err := wordAddress(words[1][:])
	if err != nil {
		return nil, err
	}
	account, err := wordAddress(words[2][:])
	if err != nil {
		return nil, err
	}
	flag, err := boolWord(words[3][:])
	if err != nil {
		return nil, err
	}
	thresholdKind, err := uintWord(words[4][:], 8)
	if err != nil {
		return nil, err
	}
	threshold, err := uintWord(words[5][:], 8)
	if err != nil {
		return nil, err
	}
	signer, err := wordAddress(words[6][:])
	if err != nil {
		return nil, err
	}
	replacement, err := wordAddress(words[7][:])
	if err != nil {
		return nil, err
	}
	kindNames := []string{"pause", "unpause", "setEntry(address,bool)", "registerPauseTarget", "registerRegistryTarget", "setThreshold", "addSigner", "removeSigner", "replaceSigner", "cancel"}
	return map[string]string{"kind": kindNames[kind], "target": target, "account": account, "flag": fmt.Sprintf("%t", flag), "threshold_kind": strconvU64(thresholdKind), "threshold": strconvU64(threshold), "signer": signer, "replacement": replacement, "cancel_proposal": "0x" + hex.EncodeToString(words[8][:]), "expected_key_fingerprint": "0x" + hex.EncodeToString(words[9][:]), "expected_target_codehash": "0x" + hex.EncodeToString(words[10][:])}, nil
}

func makeGuardProposalID(guard string, p guardProposal) [32]byte {
	action := make([]byte, 0, 11*32)
	for _, w := range p.ActionWord {
		action = append(action, w[:]...)
	}
	actionHash := keccak(action)
	encoded := append(wordUint(chainID), addressWord(guard)...)
	encoded = append(encoded, wordUint(p.Epoch)...)
	encoded = append(encoded, wordBig(new(big.Int).SetUint64(p.Nonce))...)
	encoded = append(encoded, wordBig(new(big.Int).SetUint64(p.Expiry))...)
	encoded = append(encoded, addressWord(p.Proposer)...)
	encoded = append(encoded, actionHash[:]...)
	return keccak(encoded)
}

func validateGuardArtifactABI(path string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return errors.New("guard artifact is unavailable for ABI verification")
	}
	var artifact runtimeArtifact
	if err := json.Unmarshal(b, &artifact); err != nil {
		return errors.New("guard artifact ABI is malformed")
	}
	funcs := make(map[string]abiEntry)
	for _, entry := range artifact.ABI {
		if entry.Type == "function" {
			funcs[entry.Name] = entry
		}
	}
	checks := map[string]struct{ in, out string }{
		"approve":             {"bytes32,address,bytes", ""},
		"approvalMessage":     {"bytes32,address", "bytes"},
		"proposal":            {"bytes32", "tuple"},
		"proposalStatus":      {"bytes32", "uint8"},
		"signerEligibility":   {"address", "bool,bool,bytes32"},
		"approvalFingerprint": {"bytes32,address", "bytes32"},
		"authorizedExecutor":  {"", "address"},
		"workspaceName":       {"", "string"},
		"policyEpoch":         {"", "uint64"},
		"signerCount":         {"", "uint256"},
		"signerAt":            {"uint256", "address"},
		"isSigner":            {"address", "bool"},
		"isPauseTarget":       {"address", "bool"},
		"isRegistryTarget":    {"address", "bool"},
	}
	for name, want := range checks {
		entry, ok := funcs[name]
		if !ok || abiTypes(entry.Inputs) != want.in || abiTypes(entry.Outputs) != want.out {
			return fmt.Errorf("guard artifact ABI mismatch at %s", name)
		}
	}
	proposal := funcs["proposal"]
	if len(proposal.Outputs) != 1 || len(proposal.Outputs[0].Components) != 8 || proposal.Outputs[0].Components[7].Type != "tuple" {
		return errors.New("guard proposal ABI no longer has the supported Proposal.Action tuple")
	}
	wantTop := "address,uint256,uint64,uint64,uint8,uint8,uint8,tuple"
	if abiTypes(proposal.Outputs[0].Components) != wantTop {
		return errors.New("guard Proposal ABI fields changed")
	}
	wantAction := "uint8,address,address,bool,uint8,uint8,address,address,bytes32,bytes32,bytes32"
	if abiTypes(proposal.Outputs[0].Components[7].Components) != wantAction {
		return errors.New("guard Action ABI fields changed")
	}
	return nil
}

func abiTypes(params []abiParam) string {
	items := make([]string, len(params))
	for i, p := range params {
		items[i] = p.Type
	}
	return strings.Join(items, ",")
}

func wordBig(n *big.Int) []byte { b := make([]byte, 32); n.FillBytes(b); return b }
func wordAddress(word []byte) (string, error) {
	if len(word) != 32 {
		return "", errors.New("bad address word")
	}
	for _, b := range word[:12] {
		if b != 0 {
			return "", errors.New("address word has nonzero padding")
		}
	}
	return "0x" + hex.EncodeToString(word[12:]), nil
}
func strconvU64(n uint64) string { return new(big.Int).SetUint64(n).String() }
func qoreSignFrame(payload []byte) ([]byte, error) {
	return qoresign.MessagePqSignBytes(chainName, payload)
}

func guardUint(ctx context.Context, chain rpc, guard, signature string, arg []byte, bits int) (uint64, error) {
	data := selector(signature)
	data = append(data, arg...)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
	if err != nil {
		return 0, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 32 {
		return 0, errors.New("bad uint getter result")
	}
	return uintWord(raw, bits)
}
func mustGuardUint(ctx context.Context, chain rpc, guard, signature string, bits int) uint64 {
	v, err := guardUint(ctx, chain, guard, signature, nil, bits)
	if err != nil {
		return ^uint64(0)
	}
	return v
}
func guardAddress(ctx context.Context, chain rpc, guard, signature string) (string, error) {
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + selectorHex(signature)}, "latest"})
	if err != nil {
		return "", err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 32 {
		return "", errors.New("bad address getter")
	}
	return wordAddress(raw)
}
func guardString(ctx context.Context, chain rpc, guard, signature string) (string, error) {
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + selectorHex(signature)}, "latest"})
	if err != nil {
		return "", err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil {
		return "", err
	}
	b, err := decodeABIBytes(raw)
	if err != nil || validateWorkspaceBytes(b) != nil {
		return "", errors.New("invalid workspace name")
	}
	return string(b), nil
}

func parseWorkspaceHex(value string) ([]byte, error) {
	if !strings.HasPrefix(value, "0x") || len(value) <= 2 || len(value) > 2+2048 || len(value)%2 != 0 {
		return nil, errors.New("workspace_utf8_hex must encode 1 to 1024 bytes")
	}
	for _, c := range value[2:] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return nil, errors.New("workspace_utf8_hex must use canonical lowercase hex")
		}
	}
	b, err := hex.DecodeString(value[2:])
	if err != nil || validateWorkspaceBytes(b) != nil {
		return nil, errors.New("workspace_utf8_hex is not a safe UTF-8 workspace name")
	}
	return b, nil
}

func validateWorkspaceBytes(b []byte) error {
	if len(b) == 0 || len(b) > 1024 || !utf8.Valid(b) {
		return errors.New("workspace must be valid UTF-8, 1 to 1024 bytes")
	}
	for _, r := range string(b) {
		if r <= 0x1f || r >= 0x7f && r <= 0x9f || r == 0x061c || r == 0x200e || r == 0x200f || r >= 0x202a && r <= 0x202e || r == 0x2028 || r == 0x2029 || r >= 0x2066 && r <= 0x2069 {
			return errors.New("workspace contains a terminal or bidi control")
		}
	}
	return nil
}

func quoteWorkspace(name string) string { return strconv.Quote(name) }

func inspectGuardActionTarget(ctx context.Context, chain rpc, guard string, kind uint64, words [11][32]byte, pins guardPins) (*targetEvidence, error) {
	target, err := wordAddress(words[1][:])
	if err != nil || target == "0x0000000000000000000000000000000000000000" {
		return nil, errors.New("target action has no valid target address")
	}
	registryKind := kind == 2 || kind == 4
	pin := pins.Pause
	targetType := "pause"
	if registryKind {
		pin, targetType = pins.Registry, "registry"
	}
	if pin.CodeHash == ([32]byte{}) || strings.TrimSpace(pin.Artifact) == "" {
		return nil, fmt.Errorf("%s target action requires an independent target runtime pin and artifact", targetType)
	}
	code, err := readRuntimeCode(ctx, chain, target)
	if err != nil {
		return nil, errors.New("action target has no deployed runtime code")
	}
	hash, err := verifyPinnedRuntime(code, pin.Artifact, pin.CodeHash, map[string]bool{guard: true}, false)
	if err != nil {
		return nil, fmt.Errorf("action target runtime did not match its pinned immutable-substituted artifact: %w", err)
	}
	if err := validateTargetArtifactABI(pin.Artifact, registryKind); err != nil {
		return nil, err
	}
	targetGuard, err := guardAddress(ctx, chain, target, "guard()")
	if err != nil || targetGuard != guard {
		return nil, errors.New("action target is not wired to this OrrivGuard")
	}
	registrationSelector := "isPauseTarget(address)"
	if registryKind {
		registrationSelector = "isRegistryTarget(address)"
	}
	registered, err := guardBool(ctx, chain, guard, registrationSelector, addressWord(target))
	if err != nil {
		return nil, errors.New("cannot read target registration status")
	}
	wantRegistered := targetActionShouldBeRegistered(kind)
	if registered != wantRegistered {
		return nil, errors.New("target registration state does not match the proposal action")
	}
	readback := ""
	if registryKind {
		account := "0x0000000000000000000000000000000000000001"
		if kind == 2 {
			account, err = wordAddress(words[2][:])
			if err != nil {
				return nil, err
			}
		}
		value, readErr := targetBool(ctx, chain, target, "isEntryEnabled(address)", addressWord(account))
		if readErr != nil {
			return nil, errors.New("registry target entry-state readback failed")
		}
		readback = fmt.Sprintf("isEntryEnabled(%s) = %t", account, value)
	} else {
		value, readErr := targetBool(ctx, chain, target, "paused()", nil)
		if readErr != nil {
			return nil, errors.New("pause target state readback failed")
		}
		readback = fmt.Sprintf("paused() = %t", value)
	}
	if kind == 3 || kind == 4 {
		if !bytes.Equal(hash[:], words[10][:]) {
			return nil, errors.New("registration action expectedTargetCodeHash differs from the independently pinned live target code")
		}
	}
	desired := ""
	if kind == 0 {
		desired = "paused() = true"
	} else if kind == 1 {
		desired = "paused() = false"
	} else if kind == 2 {
		flag, flagErr := boolWord(words[3][:])
		if flagErr != nil {
			return nil, flagErr
		}
		account, _ := wordAddress(words[2][:])
		desired = fmt.Sprintf("isEntryEnabled(%s) = %t", account, flag)
	}
	return &targetEvidence{Address: target, Kind: targetType, CodeHash: "0x" + hex.EncodeToString(hash[:]), Registered: registered, Guard: targetGuard, Readback: readback, Desired: desired}, nil
}

func inspectCancelVictim(ctx context.Context, chain rpc, guard string, action [11][32]byte) (*victimEvidence, error) {
	var id [32]byte
	copy(id[:], action[8][:])
	if id == ([32]byte{}) {
		return nil, errors.New("cancel action has no victim proposal id")
	}
	p, err := readGuardProposal(ctx, chain, guard, id)
	if err != nil {
		return nil, errors.New("cancel victim proposal is unavailable")
	}
	status, err := guardUint(ctx, chain, guard, "proposalStatus(bytes32)", id[:], 8)
	if err != nil || status != 1 || uint64(p.Status) != status {
		return nil, errors.New("cancel victim is no longer pending")
	}
	if makeGuardProposalID(guard, p) != id {
		return nil, errors.New("cancel victim proposal id does not match its live tuple")
	}
	return validateCancelVictimState(guard, id, p)
}

func validateCancelVictimState(guard string, id [32]byte, p guardProposal) (*victimEvidence, error) {
	if p.Status != 1 {
		return nil, errors.New("cancel victim is no longer pending")
	}
	if makeGuardProposalID(guard, p) != id {
		return nil, errors.New("cancel victim proposal id does not match its live tuple")
	}
	fields, err := guardActionFields(p.ActionWord)
	if err != nil {
		return nil, err
	}
	return &victimEvidence{ProposalID: "0x" + hex.EncodeToString(id[:]), Proposer: p.Proposer, Nonce: p.Nonce, Expiry: p.Expiry, Epoch: p.Epoch, Status: "pending", ActionFields: fields}, nil
}

func inspectSignerCandidate(ctx context.Context, chain rpc, guard string, kind uint64, action [11][32]byte) (*candidateEvidence, error) {
	candidate := action[6]
	role := "new signer"
	except := "0x0000000000000000000000000000000000000000"
	if kind == 8 {
		candidate = action[7]
		role = "replacement signer"
		var err error
		except, err = wordAddress(action[6][:])
		if err != nil {
			return nil, err
		}
		member, err := guardBool(ctx, chain, guard, "isSigner(address)", addressWord(except))
		if err != nil || !member {
			return nil, errors.New("replacement source is no longer a current guard signer")
		}
	}
	address, err := wordAddress(candidate[:])
	if err != nil || address == "0x0000000000000000000000000000000000000000" {
		return nil, errors.New("signer candidate address is invalid")
	}
	member, err := guardBool(ctx, chain, guard, "isSigner(address)", addressWord(address))
	if err != nil || member {
		return nil, errors.New("signer candidate is already a current guard signer")
	}
	status, err := readKeyStatus(ctx, chain, address)
	if err != nil || !status.Registered || !status.PossessionProven || status.AlgorithmID != 1 || len(status.PublicKey) != 2592 {
		return nil, errors.New("signer candidate is not current possession-proven ML-DSA-87")
	}
	fingerprint := keccak(status.PublicKey)
	if !candidateFingerprintMatches(action[9], fingerprint) {
		return nil, errors.New("signer candidate fingerprint differs from the action's expected fingerprint")
	}
	count, err := guardUint(ctx, chain, guard, "signerCount()", nil, 8)
	if err != nil || count < 2 || count > maxGuardSigners {
		return nil, errors.New("invalid current signer count")
	}
	existingFingerprints := make([][32]byte, 0, count)
	for i := uint64(0); i < count; i++ {
		data := append(selector("signerAt(uint256)"), wordUint(i)...)
		rawHex, callErr := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
		if callErr != nil {
			return nil, errors.New("cannot enumerate current signers for fingerprint uniqueness")
		}
		raw, decodeErr := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
		if decodeErr != nil || len(raw) != 32 {
			return nil, errors.New("malformed signerAt result")
		}
		prior, decodeErr := wordAddress(raw)
		if decodeErr != nil {
			return nil, decodeErr
		}
		if prior == except {
			continue
		}
		priorStatus, statusErr := readKeyStatus(ctx, chain, prior)
		if statusErr != nil {
			return nil, errors.New("cannot verify current signer keys for candidate uniqueness")
		}
		if !priorStatus.Registered || !priorStatus.PossessionProven || priorStatus.AlgorithmID != 1 || len(priorStatus.PublicKey) != 2592 {
			return nil, errors.New("current signer set contains a key that cannot satisfy the guard's uniqueness check")
		}
		existingFingerprints = append(existingFingerprints, keccak(priorStatus.PublicKey))
	}
	if !signerFingerprintUnique(fingerprint, existingFingerprints) {
		return nil, errors.New("signer candidate key is not unique among current signers")
	}
	return &candidateEvidence{Address: address, Fingerprint: "0x" + hex.EncodeToString(fingerprint[:]), Role: role}, nil
}

func candidateFingerprintMatches(expected, current [32]byte) bool { return expected == current }
func signerFingerprintUnique(candidate [32]byte, existing [][32]byte) bool {
	for _, fp := range existing {
		if fp == candidate {
			return false
		}
	}
	return true
}

func targetActionShouldBeRegistered(kind uint64) bool { return kind <= 2 }

func validateTargetArtifactABI(path string, registry bool) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return errors.New("target compiler artifact is unavailable")
	}
	var artifact runtimeArtifact
	if err := json.Unmarshal(b, &artifact); err != nil {
		return errors.New("target compiler artifact is malformed")
	}
	funcs := map[string]abiEntry{}
	for _, f := range artifact.ABI {
		if f.Type == "function" {
			funcs[f.Name] = f
		}
	}
	guard, ok := funcs["guard"]
	if !ok || len(guard.Inputs) != 0 || abiTypes(guard.Outputs) != "address" {
		return errors.New("target artifact ABI lacks expected guard() getter")
	}
	if registry {
		entry, ok := funcs["isEntryEnabled"]
		if !ok || abiTypes(entry.Inputs) != "address" || abiTypes(entry.Outputs) != "bool" {
			return errors.New("registry target artifact ABI changed")
		}
		setter, ok := funcs["setEntry"]
		if !ok || abiTypes(setter.Inputs) != "address,bool" || len(setter.Outputs) != 0 {
			return errors.New("registry target setter ABI changed")
		}
	} else {
		paused, ok := funcs["paused"]
		if !ok || len(paused.Inputs) != 0 || abiTypes(paused.Outputs) != "bool" {
			return errors.New("pause target artifact ABI changed")
		}
		setter, ok := funcs["setPaused"]
		if !ok || abiTypes(setter.Inputs) != "bool" || len(setter.Outputs) != 0 {
			return errors.New("pause target setter ABI changed")
		}
	}
	return nil
}

func guardBool(ctx context.Context, chain rpc, guard, signature string, arg []byte) (bool, error) {
	data := append(selector(signature), arg...)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
	if err != nil {
		return false, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 32 {
		return false, errors.New("malformed guard bool getter")
	}
	return boolWord(raw)
}
func targetBool(ctx context.Context, chain rpc, target, signature string, arg []byte) (bool, error) {
	data := selector(signature)
	data = append(data, arg...)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": target, "data": "0x" + hex.EncodeToString(data)}, "latest"})
	if err != nil {
		return false, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 32 {
		return false, errors.New("malformed target bool getter")
	}
	return boolWord(raw)
}
func guardSignerEligibility(ctx context.Context, chain rpc, guard, signer string) (bool, bool, [32]byte, error) {
	var zero [32]byte
	data := append(selector("signerEligibility(address)"), addressWord(signer)...)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
	if err != nil {
		return false, false, zero, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 96 {
		return false, false, zero, errors.New("bad signer eligibility result")
	}
	member, err := boolWord(raw[:32])
	if err != nil {
		return false, false, zero, err
	}
	eligible, err := boolWord(raw[32:64])
	if err != nil {
		return false, false, zero, err
	}
	copy(zero[:], raw[64:])
	return member, eligible, zero, nil
}
func guardFingerprint(ctx context.Context, chain rpc, guard string, id [32]byte, signer string) ([32]byte, error) {
	var out [32]byte
	data := append(selector("approvalFingerprint(bytes32,address)"), id[:]...)
	data = append(data, addressWord(signer)...)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
	if err != nil {
		return out, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 32 {
		return out, errors.New("bad approval fingerprint")
	}
	copy(out[:], raw)
	return out, nil
}

type priorApprovalState struct {
	Stored   [32]byte
	Current  [32]byte
	Eligible bool
}

func countCurrentDistinctApprovals(priors []priorApprovalState, selectedFingerprint [32]byte) (uint8, error) {
	seen := make(map[[32]byte]bool, len(priors))
	var valid uint8
	for _, p := range priors {
		if p.Stored == ([32]byte{}) {
			continue
		}
		if p.Stored == selectedFingerprint {
			return 0, errors.New("another recorded approval uses the selected signer's current key fingerprint")
		}
		if !p.Eligible || p.Current != p.Stored || seen[p.Current] {
			continue
		}
		seen[p.Current] = true
		valid++
	}
	return valid, nil
}

func validateGuardExistingApprovals(ctx context.Context, chain rpc, guard string, id [32]byte, selectedFingerprint [32]byte) (uint8, error) {
	count, err := guardUint(ctx, chain, guard, "signerCount()", nil, 8)
	if err != nil || count < 2 || count > maxGuardSigners {
		return 0, errors.New("invalid guard signer count")
	}
	priors := make([]priorApprovalState, 0, count)
	for i := uint64(0); i < count; i++ {
		data := append(selector("signerAt(uint256)"), wordUint(i)...)
		rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": guard, "data": "0x" + hex.EncodeToString(data)}, "latest"})
		if err != nil {
			return 0, errors.New("cannot enumerate current guard signers")
		}
		raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
		if err != nil || len(raw) != 32 {
			return 0, errors.New("malformed signerAt result")
		}
		signer, err := wordAddress(raw)
		if err != nil {
			return 0, err
		}
		approved, err := guardFingerprint(ctx, chain, guard, id, signer)
		if err != nil {
			return 0, errors.New("cannot read existing approval fingerprint")
		}
		if approved == ([32]byte{}) {
			continue
		}
		status, err := readKeyStatus(ctx, chain, signer)
		if err != nil {
			return 0, errors.New("cannot verify an existing approval signer against the current registry")
		}
		if !status.Registered || !status.PossessionProven || status.AlgorithmID != 1 || len(status.PublicKey) != 2592 {
			priors = append(priors, priorApprovalState{Stored: approved})
			continue
		}
		current := keccak(status.PublicKey)
		priors = append(priors, priorApprovalState{Stored: approved, Current: current, Eligible: true})
	}
	return countCurrentDistinctApprovals(priors, selectedFingerprint)
}

func printGuardReview(out io.Writer, r guardReview) error {
	if _, err := fmt.Fprintln(out, "Diana OrrivGuard approval review"); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(out, "Chain: %s (EVM %d)\nGuard: %s\nGuard runtime keccak256: %s\nWorkspace: %s\nExecutor: %s\nProposal: 0x%x\nProposal status: pending\nNonce: %d\nPolicy epoch: %d\nApprovals recorded: %d of %d required; current distinct approvals counted by guard: %d\nCurrent chain time: %s (unix %d)\nSelected signer: %s\nSigner key: current possession-proven ML-DSA-87, fingerprint 0x%x\nExact message SHA256: %s\n\nExact approved action fields:\n", chainName, chainID, r.Guard, r.CodeHash, quoteWorkspace(r.Workspace), r.Executor, r.ProposalID, r.Proposal.Nonce, r.Proposal.Epoch, r.Proposal.Approvals, r.Proposal.Required, r.ValidApprovals, time.Unix(int64(r.ChainTime), 0).UTC().Format(time.RFC3339), r.ChainTime, r.Signer, keccak(r.Status.PublicKey), r.MessageHash); err != nil {
		return err
	}
	for _, key := range []string{"kind", "target", "account", "flag", "threshold_kind", "threshold", "signer", "replacement", "cancel_proposal", "expected_key_fingerprint", "expected_target_codehash"} {
		if _, err := fmt.Fprintf(out, "  %s: %s\n", key, r.Fields[key]); err != nil {
			return err
		}
	}
	if r.TargetEvidence != nil {
		if _, err := fmt.Fprintf(out, "\nTarget identity: %s %s\nTarget runtime keccak256: %s\nTarget guard(): %s\nTarget currently registered: %t\nTarget live state readback: %s\nTarget requested state: %s\n", r.TargetEvidence.Kind, r.TargetEvidence.Address, r.TargetEvidence.CodeHash, r.TargetEvidence.Guard, r.TargetEvidence.Registered, r.TargetEvidence.Readback, r.TargetEvidence.Desired); err != nil {
			return err
		}
	}
	if r.Candidate != nil {
		if _, err := fmt.Fprintf(out, "\nSigner candidate: %s\nCandidate address: %s\nCurrent possession-proven ML-DSA-87 fingerprint: %s\nCandidate is not already a signer and key uniqueness was checked against current registered signers.\n", r.Candidate.Role, r.Candidate.Address, r.Candidate.Fingerprint); err != nil {
			return err
		}
	}
	if r.Victim != nil {
		if _, err := fmt.Fprintf(out, "\nCancellation victim: %s\nVictim proposer: %s\nVictim status: %s\nVictim nonce: %d\nVictim policy epoch: %d\nVictim expiry: %s\nVictim action fields:\n", r.Victim.ProposalID, r.Victim.Proposer, r.Victim.Status, r.Victim.Nonce, r.Victim.Epoch, time.Unix(int64(r.Victim.Expiry), 0).UTC().Format(time.RFC3339)); err != nil {
			return err
		}
		for _, key := range []string{"kind", "target", "account", "flag", "threshold_kind", "threshold", "signer", "replacement", "cancel_proposal", "expected_key_fingerprint", "expected_target_codehash"} {
			if _, err := fmt.Fprintf(out, "  %s: %s\n", key, r.Victim.ActionFields[key]); err != nil {
				return err
			}
		}
	}
	_, err := fmt.Fprintf(out, "Expiry: %s (unix %s)\nProposer: %s\n\nType SIGN only after reviewing the full action.\n", time.Unix(int64(r.Proposal.Expiry), 0).UTC().Format(time.RFC3339), r.Fields["expiry_unix"], r.Proposal.Proposer)
	return err
}
func sameGuardReview(a, b guardReview) bool {
	if a.Guard != b.Guard || a.ProposalID != b.ProposalID || a.Signer != b.Signer || a.CodeHash != b.CodeHash || a.MessageHash != b.MessageHash || a.Proposal != b.Proposal || a.Workspace != b.Workspace || a.Executor != b.Executor || a.ValidApprovals != b.ValidApprovals || !bytes.Equal(a.Message, b.Message) {
		return false
	}
	return reflect.DeepEqual(a.TargetEvidence, b.TargetEvidence) && reflect.DeepEqual(a.Victim, b.Victim) && reflect.DeepEqual(a.Candidate, b.Candidate)
}
