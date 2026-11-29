package main

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	qoresign "github.com/qorechain/qoresign/go"
)

const (
	testGuard   = "0x1111111111111111111111111111111111111111"
	testTarget  = "0x2222222222222222222222222222222222222222"
	testExec    = "0x3333333333333333333333333333333333333333"
	testSignerA = "0x4444444444444444444444444444444444444444"
	testSignerB = "0x5555555555555555555555555555555555555555"
)

func TestSecretIsNotReadUntilExplicitConfirmation(t *testing.T) {
	read := false
	reader := func(string) ([]byte, error) {
		read = true
		return []byte("secret"), nil
	}
	if _, err := secretAfterConfirmation(false, "/sensitive/key", reader); err == nil {
		t.Fatal("unconfirmed key access was allowed")
	}
	if read {
		t.Fatal("key reader ran before explicit confirmation")
	}
	if _, err := secretAfterConfirmation(true, "/sensitive/key", reader); err != nil || !read {
		t.Fatal("confirmed key access did not run")
	}
}

func TestWritePublicApprovalFileIsPrivateNoReplaceAndOneSigner(t *testing.T) {
	path := filepath.Join(t.TempDir(), "approval.json")
	contents := []byte(`{"signer":"` + testSignerA + `","calldata":"0x01"}` + "\n")
	if _, err := write0600NoReplace(path, contents); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("output mode is not 0600: %v %v", info, err)
	}
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, contents) {
		t.Fatal("approval envelope output mismatch")
	}
	if _, err := write0600NoReplace(path, contents); err == nil {
		t.Fatal("existing output file was overwritten")
	}
	if strings.Count(string(got), `"signer"`) != 1 || strings.Contains(string(got), testSignerB) {
		t.Fatal("output does not represent exactly one signer")
	}
}

func TestHasDeployedCode(t *testing.T) {
	for _, code := range []string{"0x", "0x00", "0xzz"} {
		if hasDeployedCode(code) {
			t.Fatalf("empty or malformed code accepted: %s", code)
		}
	}
	if !hasDeployedCode("0x6000") {
		t.Fatal("non-empty deployed code rejected")
	}
}

func TestReadSecretRequiresUserOnlyFileAndRejectsSymlink(t *testing.T) {
	dir := t.TempDir()
	key := filepath.Join(dir, "key.hex")
	contents := []byte(strings.Repeat("00", 4896))
	if err := os.WriteFile(key, contents, 0600); err != nil {
		t.Fatal(err)
	}
	secret, err := readSecret(key)
	if err != nil || len(secret) != 4896 {
		t.Fatalf("valid-format key file rejected: len=%d err=%v", len(secret), err)
	}
	zero(secret)
	link := filepath.Join(dir, "key-link.hex")
	if err := os.Symlink(key, link); err != nil {
		t.Fatal(err)
	}
	if _, err := readSecret(link); err == nil {
		t.Fatal("symlinked key path accepted")
	}
	loose := filepath.Join(dir, "loose.hex")
	if err := os.WriteFile(loose, contents, 0640); err != nil {
		t.Fatal(err)
	}
	if _, err := readSecret(loose); err == nil {
		t.Fatal("group-readable key file accepted")
	}
}

func TestSingleApprovalCalldataBindsOneSignerAndProposal(t *testing.T) {
	id, err := parseBytes32("0x" + strings.Repeat("ab", 32))
	if err != nil {
		t.Fatal(err)
	}
	signature := bytes.Repeat([]byte{0x5a}, 4627)
	data := encodeApprovalCalldata(id, testSignerA, signature)
	if !bytes.Equal(data[:4], selector("approve(bytes32,address,bytes)")) || !bytes.Equal(data[4:36], id[:]) {
		t.Fatal("approval calldata selector or proposal mismatch")
	}
	address, _ := hex.DecodeString(testSignerA[2:])
	if !bytes.Equal(data[48:68], address) || !bytes.Equal(data[132:132+len(signature)], signature) {
		t.Fatal("approval calldata signer or signature mismatch")
	}
	if got := new(big.Int).SetBytes(data[100:132]).Uint64(); got != uint64(len(signature)) {
		t.Fatalf("encoded signature length %d, want one ML-DSA signature", got)
	}
}

func TestConfirmRejectsPipedSign(t *testing.T) {
	var output bytes.Buffer
	confirmed, err := confirm(bufio.NewReader(strings.NewReader("SIGN\n")), &output, false)
	if err == nil || confirmed || output.Len() != 0 {
		t.Fatal("piped SIGN bypassed interactive terminal confirmation")
	}
}

func TestIsTerminalRejectsOSPipe(t *testing.T) {
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	defer writer.Close()
	if isTerminal(reader) {
		t.Fatal("OS pipe was treated as a terminal")
	}
	if isTerminalOutput(writer) {
		t.Fatal("redirected output pipe was treated as a terminal")
	}
	nullOutput, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer nullOutput.Close()
	if isTerminalOutput(nullOutput) {
		t.Fatal("/dev/null was treated as a visible review terminal")
	}
}

func TestConfirmRejectsRedirectedReviewOutput(t *testing.T) {
	_, output, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	var captured bytes.Buffer
	confirmed, err := confirm(bufio.NewReader(strings.NewReader("SIGN\n")), &captured, isTerminalOutput(output))
	if err == nil || confirmed || captured.Len() != 0 {
		t.Fatal("redirected review output allowed confirmation")
	}
}

func TestVerifyPinnedRuntimeSubstitutesImmutableAddressesAndChecksPin(t *testing.T) {
	a := testGuard
	b := testTarget
	template := make([]byte, 128)
	for i := range template {
		template[i] = byte(i + 1)
	}
	refs := map[string][]immutableReference{
		"101": {{Start: 0, Length: 32}, {Start: 64, Length: 32}},
		"102": {{Start: 32, Length: 32}},
	}
	actual := append([]byte(nil), template...)
	copy(actual[0:32], addressWord(a))
	copy(actual[64:96], addressWord(a))
	copy(actual[32:64], addressWord(b))
	artifact := runtimeArtifact{}
	artifact.DeployedBytecode.Object = hex.EncodeToString(template)
	artifact.DeployedBytecode.ImmutableReferences = refs
	artifactBytes, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "artifact.json")
	if err := os.WriteFile(path, artifactBytes, 0600); err != nil {
		t.Fatal(err)
	}
	pin := keccak(actual)
	got, err := verifyPinnedRuntime(actual, path, pin, map[string]bool{a: true, b: true}, true)
	if err != nil || got != pin {
		t.Fatalf("patched runtime rejected: %x %v", got, err)
	}
	wrongPin := [32]byte{1}
	if _, err := verifyPinnedRuntime(actual, path, wrongPin, map[string]bool{a: true, b: true}, true); err == nil {
		t.Fatal("runtime differing from trusted pin accepted")
	}
	wrongImmutable := append([]byte(nil), actual...)
	wrongImmutable[32] ^= 1
	if _, err := verifyPinnedRuntime(wrongImmutable, path, keccak(wrongImmutable), map[string]bool{a: true, b: true}, true); err == nil {
		t.Fatal("runtime immutable not matching a live constructor getter accepted")
	}
}

func TestGuardApprovalMessageParsesExactHumanReadableFields(t *testing.T) {
	guard := testGuard
	zero := "0x" + strings.Repeat("0", 64)
	zeroAddress := "0x0000000000000000000000000000000000000000"
	workspace := "Orriv 世界 🌍👩‍🚀"
	payload := "ORRIV_APPROVAL_V1\nchain=qorechain-diana\nevm_chain_id=9800" +
		"\nworkspace_utf8_hex=0x" + hex.EncodeToString([]byte(workspace)) + "\nworkspace_id=" + guard + "\nguard=" + guard +
		"\nexecutor=" + testExec + "\nproposal=0x" + strings.Repeat("1", 64) +
		"\nproposer=" + testSignerA + "\napproved_by=" + testSignerA +
		"\nkey_fingerprint=0x" + strings.Repeat("2", 64) +
		"\npolicy_epoch=3\nkind=pause\ntarget=" + testTarget +
		"\naccount=" + zeroAddress + "\nflag=false\nthreshold_kind=0\nthreshold=0" +
		"\nsigner=" + zeroAddress + "\nreplacement=" + zeroAddress +
		"\ncancel_proposal=" + zero + "\nexpected_key_fingerprint=" + zero +
		"\nexpected_target_codehash=" + zero + "\nnonce=7\nexpiry_unix=1893456000"
	message, err := qoresign.MessagePqSignBytes(chainName, []byte(payload))
	if err != nil {
		t.Fatal(err)
	}
	fields, err := parseGuardMessage(message)
	if err != nil {
		t.Fatal(err)
	}
	if fields["workspace"] != workspace || fields["workspace_utf8_hex"] != "0x"+hex.EncodeToString([]byte(workspace)) {
		t.Fatalf("workspace UTF-8 bytes were not reconstructed exactly: %#v", fields)
	}
	var words [11][32]byte
	copy(words[1][12:], mustAddressBytes(testTarget))
	copy(words[2][12:], mustAddressBytes(zeroAddress))
	copy(words[6][12:], mustAddressBytes(zeroAddress))
	copy(words[7][12:], mustAddressBytes(zeroAddress))
	if err := checkGuardActionFields(fields, words); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceEncodingValidationAndBounds(t *testing.T) {
	valid := []string{"Orriv", "组织 🚀", "👩‍🚀"} // ZWJ is intentionally allowed.
	for _, name := range valid {
		got, err := parseWorkspaceHex("0x" + hex.EncodeToString([]byte(name)))
		if err != nil || string(got) != name || !utf8.Valid(got) {
			t.Fatalf("valid workspace rejected: %q: %v", name, err)
		}
	}
	for _, raw := range [][]byte{{0xff}, {0xc0, 0xaf}, []byte("a\x00b"), []byte("x\u0085y"), []byte("x\u202ey"), []byte("x\u2066y"), []byte("x\u2028y")} {
		if _, err := parseWorkspaceHex("0x" + hex.EncodeToString(raw)); err == nil {
			t.Fatalf("unsafe/invalid workspace accepted: %x", raw)
		}
	}
	for _, encoded := range []string{"0X4142", "0xAB", "0x4", "0xgg"} {
		if _, err := parseWorkspaceHex(encoded); err == nil {
			t.Fatalf("noncanonical workspace hex accepted: %q", encoded)
		}
	}
	if got, err := parseWorkspaceHex("0x" + strings.Repeat("61", 1024)); err != nil || len(got) != 1024 {
		t.Fatalf("1024-byte workspace boundary rejected: len=%d err=%v", len(got), err)
	}
	if _, err := parseWorkspaceHex("0x" + strings.Repeat("61", 1025)); err == nil {
		t.Fatal("1025-byte workspace accepted")
	}
}

func TestGuardMessageSchemaAnd4096ByteCap(t *testing.T) {
	valid := guardTestMessage(t, "workspace_utf8_hex=0x4f72726976")
	if _, err := parseGuardMessage(valid); err != nil {
		t.Fatalf("new workspace schema rejected: %v", err)
	}
	old := guardTestMessage(t, "workspace=Orriv")
	if _, err := parseGuardMessage(old); err == nil {
		t.Fatal("old workspace field schema accepted")
	}
	if _, err := parseGuardMessage(append(valid, bytes.Repeat([]byte{' '}, 4097-len(valid))...)); err == nil {
		t.Fatal("message over the 4096-byte cap accepted")
	}
}

func guardTestMessage(t *testing.T, workspaceLine string) []byte {
	t.Helper()
	zero := "0x" + strings.Repeat("0", 64)
	zeroAddress := "0x0000000000000000000000000000000000000000"
	payload := "ORRIV_APPROVAL_V1\nchain=qorechain-diana\nevm_chain_id=9800\n" + workspaceLine + "\nworkspace_id=" + testGuard +
		"\nguard=" + testGuard + "\nexecutor=" + testExec + "\nproposal=0x" + strings.Repeat("1", 64) +
		"\nproposer=" + testSignerA + "\napproved_by=" + testSignerA + "\nkey_fingerprint=0x" + strings.Repeat("2", 64) +
		"\npolicy_epoch=1\nkind=pause\ntarget=" + testTarget + "\naccount=" + zeroAddress + "\nflag=false" +
		"\nthreshold_kind=0\nthreshold=0\nsigner=" + zeroAddress + "\nreplacement=" + zeroAddress +
		"\ncancel_proposal=" + zero + "\nexpected_key_fingerprint=" + zero + "\nexpected_target_codehash=" + zero +
		"\nnonce=1\nexpiry_unix=1893456000"
	message, err := qoresign.MessagePqSignBytes(chainName, []byte(payload))
	if err != nil {
		t.Fatal(err)
	}
	return message
}

func TestGuardMessageRejectsUnknownOrReorderedFields(t *testing.T) {
	zero := "0x" + strings.Repeat("0", 64)
	zeroAddress := "0x0000000000000000000000000000000000000000"
	payload := []byte("ORRIV_APPROVAL_V1\nchain=qorechain-diana\nevm_chain_id=9800\nworkspace_utf8_hex=0x58\nworkspace_id=" + testGuard +
		"\nguard=" + testGuard + "\nexecutor=" + testExec + "\nproposal=0x" + strings.Repeat("1", 64) +
		"\nproposer=" + testSignerA + "\napproved_by=" + testSignerA + "\nkey_fingerprint=0x" + strings.Repeat("2", 64) +
		"\npolicy_epoch=1\nkind=pause\ntarget=" + testTarget + "\naccount=" + zeroAddress + "\nflag=false" +
		"\nthreshold_kind=0\nthreshold=0\nsigner=" + zeroAddress + "\nreplacement=" + zeroAddress +
		"\ncancel_proposal=" + zero + "\nexpected_key_fingerprint=" + zero + "\nexpected_target_codehash=" + zero +
		"\nnonce=1\nexpiry_unix=1893456000")
	unknown, _ := qoresign.MessagePqSignBytes(chainName, append(append([]byte(nil), payload...), []byte("\nextra=1")...))
	if _, err := parseGuardMessage(unknown); err == nil {
		t.Fatal("unknown guard message field accepted")
	}
	reorderedPayload := bytes.Replace(payload, []byte("\nkind=pause\n"), []byte("\nthreshold=0\nkind=pause\n"), 1)
	reordered, _ := qoresign.MessagePqSignBytes(chainName, reorderedPayload)
	if _, err := parseGuardMessage(reordered); err == nil {
		t.Fatal("reordered guard message field accepted")
	}
}

func mustAddressBytes(address string) []byte {
	b, _ := hex.DecodeString(strings.TrimPrefix(address, "0x"))
	return b
}

func TestGuardArtifactABIRequiresExactProposalLayout(t *testing.T) {
	types := map[string]struct{ in, out string }{
		"approve":         {"bytes32,address,bytes", ""},
		"approvalMessage": {"bytes32,address", "bytes"}, "proposal": {"bytes32", "tuple"},
		"proposalStatus": {"bytes32", "uint8"}, "signerEligibility": {"address", "bool,bool,bytes32"},
		"approvalFingerprint": {"bytes32,address", "bytes32"}, "authorizedExecutor": {"", "address"},
		"workspaceName": {"", "string"}, "policyEpoch": {"", "uint64"}, "signerCount": {"", "uint256"},
		"signerAt": {"uint256", "address"},
		"isSigner": {"address", "bool"}, "isPauseTarget": {"address", "bool"}, "isRegistryTarget": {"address", "bool"},
	}
	var artifact runtimeArtifact
	for name, shape := range types {
		entry := abiEntry{Type: "function", Name: name, Inputs: testABIParams(shape.in), Outputs: testABIParams(shape.out)}
		if name == "proposal" {
			top := testABIParams("address,uint256,uint64,uint64,uint8,uint8,uint8,tuple")
			top[7].Components = testABIParams("uint8,address,address,bool,uint8,uint8,address,address,bytes32,bytes32,bytes32")
			entry.Outputs = []abiParam{{Type: "tuple", Components: top}}
		}
		artifact.ABI = append(artifact.ABI, entry)
	}
	b, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "guard.json")
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateGuardArtifactABI(path); err != nil {
		t.Fatalf("valid ABI rejected: %v", err)
	}
	artifact.ABI[0].Name = "changed"
	b, _ = json.Marshal(artifact)
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateGuardArtifactABI(path); err == nil {
		t.Fatal("changed approval ABI accepted")
	}
}

func testABIParams(types string) []abiParam {
	if types == "" {
		return nil
	}
	parts := strings.Split(types, ",")
	out := make([]abiParam, len(parts))
	for i, p := range parts {
		out[i].Type = p
	}
	return out
}

func TestGuardProposalIDBindsActionAndEpoch(t *testing.T) {
	p := guardProposal{Proposer: testSignerA, Nonce: 7, Expiry: 1893456000, Epoch: 3}
	copy(p.ActionWord[1][12:], mustAddressBytes(testTarget))
	id := makeGuardProposalID(testGuard, p)
	changed := p
	changed.ActionWord[3][31] = 1
	if makeGuardProposalID(testGuard, changed) == id {
		t.Fatal("proposal id did not bind action tuple")
	}
	changed = p
	changed.Epoch++
	if makeGuardProposalID(testGuard, changed) == id {
		t.Fatal("proposal id did not bind epoch")
	}
}

func TestGuardCountsOnlyCurrentDistinctApprovalsAndRejectsSelectedDuplicate(t *testing.T) {
	old, live, selected := [32]byte{1}, [32]byte{2}, [32]byte{3}
	priors := []priorApprovalState{
		{Stored: old, Current: live, Eligible: true}, // rotated, no longer counts
		{Stored: live, Current: live, Eligible: true},
		{Stored: live, Current: live, Eligible: true}, // same fingerprint counts once
	}
	count, err := countCurrentDistinctApprovals(priors, selected)
	if err != nil || count != 1 {
		t.Fatalf("valid distinct count = %d, err %v", count, err)
	}
	priors = append(priors, priorApprovalState{Stored: selected})
	if _, err := countCurrentDistinctApprovals(priors, selected); err == nil {
		t.Fatal("existing stored fingerprint equal to selected key was not rejected")
	}
}

func TestChangedGuardReviewCannotReachKeyReader(t *testing.T) {
	base := guardReview{Guard: testGuard, ProposalID: [32]byte{1}, Signer: testSignerA, Message: []byte("approved action")}
	changed := base
	changed.Message = []byte("different action")
	read := false
	reader := func(string) ([]byte, error) { read = true; return []byte("dummy"), nil }
	if _, err := secretAfterGuardReview(true, base, changed, "/dummy", reader); err == nil {
		t.Fatal("changed action review allowed key access")
	}
	if read {
		t.Fatal("changed action review accessed key")
	}
	if _, err := secretAfterGuardReview(false, base, base, "/dummy", reader); err == nil {
		t.Fatal("unconfirmed review allowed key access")
	}
	if read {
		t.Fatal("unconfirmed review accessed key")
	}
}

func TestGuardTargetRegistrationStateMatchesActionKind(t *testing.T) {
	for kind := uint64(0); kind <= 2; kind++ {
		if !targetActionShouldBeRegistered(kind) {
			t.Fatalf("normal target action %d did not require registration", kind)
		}
	}
	for kind := uint64(3); kind <= 4; kind++ {
		if targetActionShouldBeRegistered(kind) {
			t.Fatalf("registration action %d expected pre-registration", kind)
		}
	}
}

func TestCancelReviewDecodesVictimStatusProposerAndAction(t *testing.T) {
	p := guardProposal{Proposer: testSignerA, Nonce: 11, Expiry: 1893456000, Epoch: 4, Status: 1}
	p.ActionWord[0][31] = 5 // setThreshold
	p.ActionWord[4][31] = 3 // Governance
	p.ActionWord[5][31] = 2
	id := makeGuardProposalID(testGuard, p)
	victim, err := validateCancelVictimState(testGuard, id, p)
	if err != nil {
		t.Fatal(err)
	}
	if victim.ProposalID != "0x"+hex.EncodeToString(id[:]) || victim.Proposer != testSignerA || victim.Status != "pending" || victim.ActionFields["kind"] != "setThreshold" || victim.ActionFields["threshold_kind"] != "3" || victim.ActionFields["threshold"] != "2" {
		t.Fatalf("victim review incomplete: %+v", victim)
	}
	p.Status = 2
	if _, err := validateCancelVictimState(testGuard, id, p); err == nil {
		t.Fatal("executed victim proposal accepted for cancellation review")
	}
}

func TestCandidateFingerprintMustMatchGovernanceAction(t *testing.T) {
	var fp [32]byte
	fp[0] = 7
	if !candidateFingerprintMatches(fp, fp) {
		t.Fatal("matching current candidate fingerprint rejected")
	}
	var different [32]byte
	different[0] = 8
	if candidateFingerprintMatches(fp, different) {
		t.Fatal("rotated candidate fingerprint accepted")
	}
	if !signerFingerprintUnique(fp, [][32]byte{different}) {
		t.Fatal("unique current candidate fingerprint rejected")
	}
	if signerFingerprintUnique(fp, [][32]byte{different, fp}) {
		t.Fatal("candidate fingerprint duplicate among current signers accepted")
	}
}

func TestChangedRunReviewPromptsAgainBeforeAnyKeyRead(t *testing.T) {
	initial := guardReview{Guard: testGuard, ProposalID: [32]byte{1}, Signer: testSignerA, Message: []byte("action A")}
	changed := initial
	changed.Message = []byte("action B")
	loads := 0
	load := func() (guardReview, error) { loads++; return changed, nil }
	var output bytes.Buffer
	accepted, current, confirmed, err := confirmAndRefreshGuardReview(initial, load, strings.NewReader("SIGN\nNO\n"), &output, true)
	if err == nil || confirmed || loads != 1 {
		t.Fatalf("changed review confirmation result: confirmed=%t loads=%d err=%v", confirmed, loads, err)
	}
	read := false
	reader := func(string) ([]byte, error) { read = true; return []byte("dummy"), nil }
	if _, err := secretAfterGuardReview(confirmed, accepted, current, "/dummy", reader); err == nil {
		t.Fatal("declined changed review reached key reader")
	}
	if read {
		t.Fatal("declining changed review read key")
	}
}

func TestCurrentFoundryArtifactMatchesSignerAndImmutableExpectations(t *testing.T) {
	path := "../../contracts/out/OrrivGuard.sol/OrrivGuard.json"
	if _, err := os.Stat(path); err != nil {
		t.Skip("current Foundry artifact is not available")
	}
	if err := validateGuardArtifactABI(path); err != nil {
		t.Fatalf("current contract ABI changed: %v", err)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var artifact runtimeArtifact
	if err := json.Unmarshal(b, &artifact); err != nil {
		t.Fatal(err)
	}
	template, err := hex.DecodeString(strings.TrimPrefix(artifact.DeployedBytecode.Object, "0x"))
	if err != nil {
		t.Fatal(err)
	}
	refs := artifact.DeployedBytecode.ImmutableReferences
	if len(refs) != 1 {
		t.Fatalf("unexpected guard immutable groups: %#v", refs)
	}
	actual := append([]byte(nil), template...)
	for _, group := range refs {
		if len(group) == 0 {
			t.Fatal("guard executor immutable group is empty")
		}
		for _, ref := range group {
			if ref.Start < 0 || ref.Length != 32 || ref.Start+ref.Length > len(actual) {
				t.Fatalf("invalid guard immutable reference: %#v", ref)
			}
			copy(actual[ref.Start:ref.Start+ref.Length], addressWord(testExec))
		}
	}
	if _, err := verifyPinnedRuntime(actual, path, keccak(actual), map[string]bool{testExec: true}, false); err != nil {
		t.Fatalf("current runtime template substitution failed: %v", err)
	}
}

func TestCurrentTargetArtifactsSupportPinnedGuardWiring(t *testing.T) {
	for _, tc := range []struct {
		path     string
		registry bool
	}{
		{"../../contracts/out/PauseTarget.sol/PauseTarget.json", false},
		{"../../contracts/out/RegistryTarget.sol/RegistryTarget.json", true},
	} {
		if _, err := os.Stat(tc.path); err != nil {
			t.Skipf("target artifact unavailable: %s", tc.path)
		}
		if err := validateTargetArtifactABI(tc.path, tc.registry); err != nil {
			t.Fatalf("target ABI mismatch (%s): %v", tc.path, err)
		}
		b, err := os.ReadFile(tc.path)
		if err != nil {
			t.Fatal(err)
		}
		var artifact runtimeArtifact
		if err := json.Unmarshal(b, &artifact); err != nil {
			t.Fatal(err)
		}
		setterName := "setPaused"
		if tc.registry {
			setterName = "setEntry"
		}
		mutated := artifact
		for i := range mutated.ABI {
			if mutated.ABI[i].Name == setterName && len(mutated.ABI[i].Inputs) > 0 {
				mutated.ABI[i].Inputs[0].Type = "bytes32"
			}
		}
		mutatedBytes, err := json.Marshal(mutated)
		if err != nil {
			t.Fatal(err)
		}
		badPath := filepath.Join(t.TempDir(), "bad-target.json")
		if err := os.WriteFile(badPath, mutatedBytes, 0600); err != nil {
			t.Fatal(err)
		}
		if err := validateTargetArtifactABI(badPath, tc.registry); err == nil {
			t.Fatalf("target setter ABI mutation accepted: %s", setterName)
		}
		template, err := hex.DecodeString(strings.TrimPrefix(artifact.DeployedBytecode.Object, "0x"))
		if err != nil {
			t.Fatal(err)
		}
		if len(artifact.DeployedBytecode.ImmutableReferences) == 0 {
			t.Fatalf("target artifact has no guard immutable: %s", tc.path)
		}
		actual := append([]byte(nil), template...)
		for _, refs := range artifact.DeployedBytecode.ImmutableReferences {
			for _, ref := range refs {
				copy(actual[ref.Start:ref.Start+ref.Length], addressWord(testGuard))
			}
		}
		if _, err := verifyPinnedRuntime(actual, tc.path, keccak(actual), map[string]bool{testGuard: true}, false); err != nil {
			t.Fatalf("target runtime immutable substitution failed (%s): %v", tc.path, err)
		}
	}
}
