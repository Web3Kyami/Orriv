package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	qoresign "github.com/qorechain/qoresign/go"
	"golang.org/x/crypto/sha3"
)

const (
	chainName     = "qorechain-diana"
	chainID       = uint64(9800)
	evmsRPC       = "https://evm-testnet.qore.host"
	messagePrefix = "qorechain-msg-v1|qorechain-diana|"
	callTimeout   = 12 * time.Second
)

type options struct {
	GuardAddress           string
	ProposalID             string
	Signer                 string
	KeyFile                string
	OutputPath             string
	GuardCodeHash          string
	GuardArtifact          string
	PauseTargetCodeHash    string
	RegistryTargetCodeHash string
	PauseTargetArtifact    string
	RegistryTargetArtifact string
}

type keyStatus struct {
	Registered       bool
	AlgorithmID      uint8
	PublicKey        []byte
	PossessionProven bool
}

type immutableReference struct {
	Start  int `json:"start"`
	Length int `json:"length"`
}

type runtimeArtifact struct {
	ABI              []abiEntry `json:"abi"`
	DeployedBytecode struct {
		Object              string                           `json:"object"`
		ImmutableReferences map[string][]immutableReference  `json:"immutableReferences"`
		LinkReferences      map[string]map[string][]struct{} `json:"linkReferences"`
	} `json:"deployedBytecode"`
}

type abiEntry struct {
	Type    string     `json:"type"`
	Name    string     `json:"name"`
	Inputs  []abiParam `json:"inputs"`
	Outputs []abiParam `json:"outputs"`
}

type abiParam struct {
	Type       string     `json:"type"`
	Components []abiParam `json:"components"`
}

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int    `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

type rpcResponse struct {
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code int `json:"code"`
	} `json:"error"`
}

type rpc interface {
	Call(context.Context, string, any, any) error
}

type httpRPC struct{}

func (httpRPC) Call(ctx context.Context, method string, params, out any) error {
	body, err := json.Marshal(rpcRequest{"2.0", 1, method, params})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, evmsRPC, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: callTimeout}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("RPC HTTP status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return err
	}
	var decoded rpcResponse
	if json.Unmarshal(data, &decoded) != nil || decoded.Error != nil || len(decoded.Result) == 0 {
		return errors.New("RPC returned an error or malformed result")
	}
	return json.Unmarshal(decoded.Result, out)
}

func main() {
	var opt options
	flag.StringVar(&opt.GuardAddress, "guard", "", "deployed OrrivGuard address")
	flag.StringVar(&opt.ProposalID, "proposal-id", "", "existing proposal id (bytes32)")
	flag.StringVar(&opt.Signer, "signer", "", "one eligible signer account address")
	flag.StringVar(&opt.KeyFile, "key-file", "", "one local 0600 hex-encoded ML-DSA-87 private key file")
	flag.StringVar(&opt.OutputPath, "out", "", "new 0600 file for one public approval envelope/calldata")
	flag.StringVar(&opt.GuardCodeHash, "guard-code-hash", "", "independently pinned expected keccak256 of deployed guard runtime bytecode")
	flag.StringVar(&opt.GuardArtifact, "guard-artifact", "../../contracts/out/OrrivGuard.sol/OrrivGuard.json", "compiler artifact used to verify guard immutable substitutions")
	flag.StringVar(&opt.PauseTargetCodeHash, "pause-target-code-hash", "", "independently pinned PauseTarget runtime keccak256")
	flag.StringVar(&opt.RegistryTargetCodeHash, "registry-target-code-hash", "", "independently pinned RegistryTarget runtime keccak256")
	flag.StringVar(&opt.PauseTargetArtifact, "pause-target-artifact", "../../contracts/out/PauseTarget.sol/PauseTarget.json", "compiler artifact used for PauseTarget immutable substitution")
	flag.StringVar(&opt.RegistryTargetArtifact, "registry-target-artifact", "../../contracts/out/RegistryTarget.sol/RegistryTarget.json", "compiler artifact used for RegistryTarget immutable substitution")
	flag.Parse()
	if flag.NArg() != 0 {
		fail(errors.New("unexpected positional argument"))
	}
	if err := runGuard(opt, httpRPC{}, os.Stdin, os.Stdout, readSecret, signExact, localVerify); err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "guard-signer signing failed:", err)
	os.Exit(1)
}

func confirm(input *bufio.Reader, output io.Writer, interactive bool) (bool, error) {
	if !interactive {
		return false, errors.New("interactive terminal required for signing confirmation; no key file was opened")
	}
	if _, err := fmt.Fprint(output, "Confirmation: "); err != nil {
		return false, err
	}
	line, err := input.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return false, err
	}
	return strings.TrimSpace(line) == "SIGN", nil
}

func isTerminal(input io.Reader) bool {
	file, ok := input.(*os.File)
	if !ok {
		return false
	}
	return terminalFile(file)
}

func isTerminalOutput(output io.Writer) bool {
	file, ok := output.(*os.File)
	if !ok {
		return false
	}
	return terminalFile(file)
}

func terminalFile(file *os.File) bool {
	var term syscall.Termios
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, file.Fd(), uintptr(syscall.TCGETS), uintptr(unsafe.Pointer(&term)))
	return errno == 0
}

func readKeyStatus(ctx context.Context, chain rpc, address string) (keyStatus, error) {
	addr, _ := hex.DecodeString(address[2:])
	call := "0x" + selectorHex("pqcKeyStatus(address)") + strings.Repeat("0", 24) + hex.EncodeToString(addr)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": "0x0000000000000000000000000000000000000a02", "data": call}, "latest"})
	if err != nil {
		return keyStatus{}, err
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) < 160 {
		return keyStatus{}, errors.New("malformed Diana key status")
	}
	registered, err := boolWord(raw[:32])
	if err != nil {
		return keyStatus{}, err
	}
	algorithm, err := uintWord(raw[32:64], 8)
	if err != nil {
		return keyStatus{}, err
	}
	keyOffset := new(big.Int).SetBytes(raw[64:96])
	possession, err := boolWord(raw[96:128])
	if err != nil {
		return keyStatus{}, err
	}
	if !keyOffset.IsUint64() || keyOffset.Uint64() != 128 || keyOffset.Uint64()+32 > uint64(len(raw)) {
		return keyStatus{}, errors.New("invalid key-status offset")
	}
	start := int(keyOffset.Uint64())
	keyLength := new(big.Int).SetBytes(raw[start : start+32])
	if !keyLength.IsUint64() || keyLength.Uint64() > uint64(len(raw)-start-32) {
		return keyStatus{}, errors.New("invalid key-status key length")
	}
	keyLen := int(keyLength.Uint64())
	if start+32+pad32(keyLen) != len(raw) {
		return keyStatus{}, errors.New("noncanonical key-status padding or trailing data")
	}
	pub := append([]byte(nil), raw[start+32:start+32+keyLen]...)
	return keyStatus{registered, uint8(algorithm), pub, possession}, nil
}

func readRuntimeCode(ctx context.Context, chain rpc, address string) ([]byte, error) {
	code, err := ethCallResult(ctx, chain, "eth_getCode", []any{address, "latest"})
	if err != nil || !strings.HasPrefix(code, "0x") || !hasDeployedCode(code) {
		return nil, errors.New("runtime code read failed or address has no code")
	}
	decoded, err := hex.DecodeString(strings.TrimPrefix(code, "0x"))
	if err != nil {
		return nil, errors.New("runtime code is malformed")
	}
	return decoded, nil
}

func verifyPinnedRuntime(actual []byte, artifactPath string, expectedHash [32]byte, permittedImmutables map[string]bool, requireEveryAddress bool) ([32]byte, error) {
	liveHash := keccak(actual)
	if liveHash != expectedHash {
		return liveHash, errors.New("live runtime hash differs from the independently supplied pin")
	}
	artifactBytes, err := os.ReadFile(artifactPath)
	if err != nil {
		return liveHash, errors.New("compiler artifact cannot be read")
	}
	var artifact runtimeArtifact
	if json.Unmarshal(artifactBytes, &artifact) != nil {
		return liveHash, errors.New("compiler artifact is malformed")
	}
	for _, fileRefs := range artifact.DeployedBytecode.LinkReferences {
		for _, refs := range fileRefs {
			if len(refs) != 0 {
				return liveHash, errors.New("linked libraries are unsupported")
			}
		}
	}
	template, err := hex.DecodeString(strings.TrimPrefix(artifact.DeployedBytecode.Object, "0x"))
	if err != nil || len(template) != len(actual) || len(artifact.DeployedBytecode.ImmutableReferences) == 0 {
		return liveHash, errors.New("compiler runtime template length or immutable references do not match expected contract")
	}
	seen := make(map[string]bool, len(permittedImmutables))
	for _, refs := range artifact.DeployedBytecode.ImmutableReferences {
		if len(refs) == 0 {
			return liveHash, errors.New("empty immutable reference group")
		}
		var value []byte
		for i, ref := range refs {
			if ref.Start < 0 || ref.Length != 32 || ref.Start+ref.Length > len(actual) {
				return liveHash, errors.New("immutable reference has invalid range or size")
			}
			current := actual[ref.Start : ref.Start+ref.Length]
			if i == 0 {
				value = append([]byte(nil), current...)
			} else if !bytes.Equal(value, current) {
				return liveHash, errors.New("one immutable has inconsistent runtime values")
			}
		}
		matched := ""
		for address := range permittedImmutables {
			if bytes.Equal(value, addressWord(address)) {
				matched = address
				break
			}
		}
		if matched == "" || seen[matched] {
			return liveHash, errors.New("immutable value does not match a unique live constructor getter")
		}
		seen[matched] = true
		for _, ref := range refs {
			copy(template[ref.Start:ref.Start+ref.Length], value)
		}
	}
	if requireEveryAddress && len(seen) != len(permittedImmutables) {
		return liveHash, errors.New("runtime immutable set differs from the supplied live getters")
	}
	if !requireEveryAddress && len(seen) != 1 {
		return liveHash, errors.New("runtime must have exactly one immutable address value")
	}
	if !bytes.Equal(template, actual) {
		return liveHash, errors.New("live runtime differs from compiler artifact after immutable substitution")
	}
	return liveHash, nil
}

func readLatestTimestamp(ctx context.Context, chain rpc) (uint64, error) {
	var block struct {
		Timestamp string `json:"timestamp"`
	}
	if err := chain.Call(ctx, "eth_getBlockByNumber", []any{"latest", false}, &block); err != nil {
		return 0, err
	}
	return parseHexUint(block.Timestamp, 64)
}

func verifyOnChain(ctx context.Context, chain rpc, pub, signature, message []byte) (bool, error) {
	call := make([]byte, 4+96)
	copy(call[:4], selector("pqcVerify(bytes,bytes,bytes)"))
	putWord(call[4:36], 96)
	putWord(call[36:68], uint64(96+32+pad32(len(pub))))
	putWord(call[68:100], uint64(96+32+pad32(len(pub))+32+pad32(len(signature))))
	call = appendDynamic(call, pub)
	call = appendDynamic(call, signature)
	call = appendDynamic(call, message)
	rawHex, err := ethCallResult(ctx, chain, "eth_call", []any{map[string]string{"to": "0x0000000000000000000000000000000000000a01", "data": "0x" + hex.EncodeToString(call)}, "latest"})
	if err != nil {
		return false, errors.New("Diana pqcVerify call failed")
	}
	raw, err := hex.DecodeString(strings.TrimPrefix(rawHex, "0x"))
	if err != nil || len(raw) != 32 {
		return false, errors.New("Diana pqcVerify returned malformed data")
	}
	return boolWord(raw)
}

func readSecret(path string) ([]byte, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return nil, errors.New("key file must be a regular 0600 file")
	}
	owner, ok := info.Sys().(*syscall.Stat_t)
	if !ok || owner.Uid != uint32(os.Geteuid()) {
		return nil, errors.New("key file must be owned by the current user")
	}
	contents, err := io.ReadAll(io.LimitReader(file, 9793))
	if err != nil || len(contents) != 9792 {
		zero(contents)
		return nil, errors.New("malformed key file")
	}
	secret := make([]byte, hex.DecodedLen(len(contents)))
	n, err := hex.Decode(secret, contents)
	zero(contents)
	if err != nil || n != 4896 {
		zero(secret)
		return nil, errors.New("malformed key file")
	}
	return secret, nil
}

func secretAfterConfirmation(confirmed bool, path string, readKey func(string) ([]byte, error)) ([]byte, error) {
	if !confirmed {
		return nil, errors.New("signing cancelled; no key file was opened")
	}
	return readKey(path)
}

func signExact(secret, message []byte) ([]byte, error) {
	return qoresign.PqSign(secret, message, false)
}
func localVerify(pub, message, signature []byte) bool {
	return qoresign.PqVerify(pub, message, signature)
}

func write0600NoReplace(path string, contents []byte) (string, error) {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", err
	}
	remove := true
	defer func() {
		_ = file.Close()
		if remove {
			_ = os.Remove(path)
		}
	}()
	if err := file.Chmod(0600); err != nil {
		return "", err
	}
	if _, err := file.Write(contents); err != nil {
		return "", err
	}
	if err := file.Sync(); err != nil {
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return "", errors.New("output file failed mode/type check")
	}
	remove = false
	hash := sha256.Sum256(contents)
	return hex.EncodeToString(hash[:]), nil
}

func encodeApprovalCalldata(id [32]byte, signer string, signature []byte) []byte {
	address, _ := hex.DecodeString(signer[2:])
	result := append([]byte{}, selector("approve(bytes32,address,bytes)")...)
	result = append(result, id[:]...)
	addressWord := make([]byte, 32)
	copy(addressWord[12:], address)
	result = append(result, addressWord...)
	result = append(result, wordUint(96)...)
	return appendDynamic(result, signature)
}

func selector(signature string) []byte    { hash := keccak([]byte(signature)); return hash[:4] }
func selectorHex(signature string) string { return hex.EncodeToString(selector(signature)) }
func keccak(data []byte) [32]byte {
	h := sha3.NewLegacyKeccak256()
	_, _ = h.Write(data)
	var out [32]byte
	h.Sum(out[:0])
	return out
}
func addressWord(address string) []byte {
	result := make([]byte, 32)
	b, _ := hex.DecodeString(address[2:])
	copy(result[12:], b)
	return result
}

func hasDeployedCode(code string) bool {
	b, err := hex.DecodeString(strings.TrimPrefix(code, "0x"))
	if err != nil || len(b) == 0 {
		return false
	}
	for _, octet := range b {
		if octet != 0 {
			return true
		}
	}
	return false
}
func normalizeAddress(input string) (string, error) {
	if len(input) != 42 || !strings.HasPrefix(input, "0x") {
		return "", errors.New("invalid address")
	}
	b, err := hex.DecodeString(input[2:])
	if err != nil || len(b) != 20 {
		return "", errors.New("invalid address")
	}
	return "0x" + hex.EncodeToString(b), nil
}
func parseBytes32(input string) ([32]byte, error) {
	var out [32]byte
	if len(input) != 66 || !strings.HasPrefix(input, "0x") {
		return out, errors.New("invalid bytes32")
	}
	b, err := hex.DecodeString(input[2:])
	if err != nil || len(b) != 32 {
		return out, errors.New("invalid bytes32")
	}
	copy(out[:], b)
	return out, nil
}
func parseCanonicalUint(value string, bits int) (uint64, error) {
	n, err := strconv.ParseUint(value, 10, bits)
	if err != nil || strconv.FormatUint(n, 10) != value {
		return 0, errors.New("noncanonical unsigned integer")
	}
	return n, nil
}
func parseHexUint(value string, bits int) (uint64, error) {
	if !strings.HasPrefix(value, "0x") {
		return 0, errors.New("invalid hex integer")
	}
	n, ok := new(big.Int).SetString(strings.TrimPrefix(value, "0x"), 16)
	if !ok || !n.IsUint64() || n.BitLen() > bits {
		return 0, errors.New("invalid hex integer")
	}
	return n.Uint64(), nil
}
func uintWord(word []byte, bits int) (uint64, error) {
	if len(word) != 32 {
		return 0, errors.New("invalid ABI integer word")
	}
	for _, b := range word[:24] {
		if b != 0 {
			return 0, errors.New("ABI integer overflow")
		}
	}
	n := new(big.Int).SetBytes(word)
	if !n.IsUint64() || n.BitLen() > bits {
		return 0, errors.New("ABI integer overflow")
	}
	return n.Uint64(), nil
}
func boolWord(word []byte) (bool, error) {
	if len(word) != 32 {
		return false, errors.New("invalid ABI bool")
	}
	for _, b := range word[:31] {
		if b != 0 {
			return false, errors.New("invalid ABI bool")
		}
	}
	if word[31] > 1 {
		return false, errors.New("invalid ABI bool")
	}
	return word[31] == 1, nil
}
func decodeABIBytes(encoded []byte) ([]byte, error) {
	if len(encoded) < 64 {
		return nil, errors.New("ABI bytes result too short")
	}
	offset := new(big.Int).SetBytes(encoded[:32])
	if !offset.IsUint64() || offset.Uint64() != 32 || offset.Uint64()+32 > uint64(len(encoded)) {
		return nil, errors.New("ABI bytes offset out of range")
	}
	start := int(offset.Uint64())
	length := new(big.Int).SetBytes(encoded[start : start+32])
	if !length.IsUint64() || length.Uint64() > uint64(len(encoded)-start-32) {
		return nil, errors.New("ABI bytes length out of range")
	}
	end := start + 32 + int(length.Uint64())
	if end+pad32(int(length.Uint64()))-int(length.Uint64()) != len(encoded) {
		return nil, errors.New("noncanonical ABI bytes padding or trailing data")
	}
	return append([]byte(nil), encoded[start+32:end]...), nil
}
func isPrintable(payload []byte) bool {
	if len(payload) == 0 {
		return false
	}
	for _, b := range payload {
		if b == '\n' {
			continue
		}
		if b < 0x20 || b > 0x7e {
			return false
		}
	}
	return true
}
func ethCallResult(ctx context.Context, chain rpc, method string, params any) (string, error) {
	var result string
	err := chain.Call(ctx, method, params, &result)
	return result, err
}
func wordUint(n uint64) []byte { b := make([]byte, 32); putWord(b, n); return b }
func putWord(dst []byte, n uint64) {
	for i := 31; i >= 24; i-- {
		dst[i] = byte(n)
		n >>= 8
	}
}
func appendDynamic(dst, value []byte) []byte {
	dst = append(dst, wordUint(uint64(len(value)))...)
	dst = append(dst, value...)
	if rem := len(value) % 32; rem != 0 {
		dst = append(dst, make([]byte, 32-rem)...)
	}
	return dst
}
func pad32(n int) int { return (n + 31) / 32 * 32 }
func zero(data []byte) {
	for i := range data {
		data[i] = 0
	}
}
