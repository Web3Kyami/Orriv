// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PauseTarget} from "./targets/PauseTarget.sol";
import {RegistryTarget} from "./targets/RegistryTarget.sol";

interface IQorePQCGuard {
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool valid);
    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven);
}

/// @notice Diana scoped typed-action multisig guard. This is an implementation draft, not audited.
/// @dev No arbitrary call, owner, upgrade, or target-side administrator path is provided.
contract OrrivGuard {
    error UnsupportedChain();
    error InvalidConfiguration();
    error InvalidAction();
    error Unauthorized();
    error UnauthorizedSigner();
    error InvalidExpiry();
    error UnknownProposal();
    error WrongStatus();
    error Expired();
    error InvalidKey();
    error InvalidSignature();
    error DuplicateApproval();
    error DuplicateKey();
    error StaleApproval();
    error InsufficientApprovals();
    error TargetNotRegistered();
    error TargetNotWired();
    error DuplicateTarget();
    error TooManyTargets();
    error InvalidThreshold();
    error SignerLimit();
    error SignerMissing();
    error SignerExists();
    error QuorumWouldBeUnreachable();
    error ReentrantCall();

    uint256 public constant DIANA_CHAIN_ID = 9800;
    uint8 public constant ML_DSA_87 = 1;
    uint256 public constant PUBLIC_KEY_LENGTH = 2592;
    uint256 public constant SIGNATURE_LENGTH = 4627;
    uint256 public constant MAX_SIGNERS = 16;
    uint256 public constant MAX_TARGETS_PER_KIND = 8;
    uint256 public constant MAX_WORKSPACE_NAME_BYTES = 1024;
    uint256 public constant MAX_EXPIRY_SECONDS = 30 days;
    bytes private constant QORE_PREFIX = "qorechain-msg-v1|qorechain-diana|";
    IQorePQCGuard private constant VERIFIER = IQorePQCGuard(0x0000000000000000000000000000000000000a01);
    IQorePQCGuard private constant REGISTRY = IQorePQCGuard(0x0000000000000000000000000000000000000a02);

    enum Kind {
        Pause,
        Unpause,
        SetEntry,
        RegisterPauseTarget,
        RegisterRegistryTarget,
        SetThreshold,
        AddSigner,
        RemoveSigner,
        ReplaceSigner,
        Cancel
    }
    enum ThresholdKind {
        Pause,
        Unpause,
        Registry,
        Governance
    }
    enum Status {
        None,
        Pending,
        Executed,
        Cancelled
    }

    struct Action {
        Kind kind;
        address target;
        address account;
        bool flag;
        ThresholdKind thresholdKind;
        uint8 threshold;
        address signer;
        address replacement;
        bytes32 cancelProposal;
        bytes32 expectedFingerprint;
        bytes32 expectedTargetCodeHash;
    }

    struct Proposal {
        address proposer;
        uint256 nonce;
        uint64 expiry;
        uint64 epoch;
        uint8 approvals;
        uint8 required;
        Status status;
        Action action;
    }

    address public immutable authorizedExecutor;
    string public workspaceName;
    uint256 public nextNonce;
    uint64 public policyEpoch;
    uint8 public pauseThreshold;
    uint8 public unpauseThreshold;
    uint8 public registryThreshold;
    uint8 public governanceThreshold;
    uint256 public signerCount;

    mapping(address => bool) public isSigner;
    mapping(address => uint256) private signerIndex;
    address[] private signers;
    address[] private pauseTargets;
    address[] private registryTargets;
    mapping(address => bool) public isPauseTarget;
    mapping(address => bool) public isRegistryTarget;
    mapping(address => bytes32) private targetCodeHash;
    mapping(bytes32 => Proposal) private proposals;
    mapping(bytes32 => mapping(address => bytes32)) public approvalFingerprint;
    uint256 private entered;

    event ProposalCreated(
        bytes32 indexed proposalId,
        uint256 indexed nonce,
        address indexed proposer,
        uint64 expiry,
        uint8 required,
        bytes32 actionHash
    );
    event ApprovalRecorded(bytes32 indexed proposalId, address indexed signer, bytes32 fingerprint, uint8 approvals);
    event ProposalExecuted(bytes32 indexed proposalId, Kind kind, address indexed target);
    event ProposalCancelled(bytes32 indexed proposalId, address indexed by);
    event TargetRegistered(address indexed target, Kind targetKind, bytes32 codeHash);
    event SignerSetChanged(address indexed signer, bool enabled, bytes32 fingerprint);
    event ThresholdChanged(ThresholdKind indexed kind, uint8 threshold, uint64 epoch);

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    constructor(
        string memory workspaceName_,
        address executor_,
        address[] memory initialSigners,
        uint8 pauseThreshold_,
        uint8 unpauseThreshold_,
        uint8 registryThreshold_,
        uint8 governanceThreshold_
    ) {
        if (block.chainid != DIANA_CHAIN_ID) revert UnsupportedChain();
        bytes memory nameBytes = bytes(workspaceName_);
        if (!_validWorkspaceName(nameBytes) || executor_ == address(0)) {
            revert InvalidConfiguration();
        }
        if (initialSigners.length < 2 || initialSigners.length > MAX_SIGNERS) revert InvalidConfiguration();
        workspaceName = workspaceName_;
        authorizedExecutor = executor_;
        bytes32[] memory bootstrapFingerprints = new bytes32[](initialSigners.length);
        // The signer cap keeps the registry reads and pairwise uniqueness checks bounded.
        for (uint256 i; i < initialSigners.length; ++i) {
            address signer = initialSigners[i];
            if (signer == address(0) || isSigner[signer]) revert InvalidConfiguration();
            bytes32 fingerprint = keccak256(_currentPubkey(signer));
            for (uint256 j; j < i; ++j) {
                if (bootstrapFingerprints[j] == fingerprint) revert InvalidConfiguration();
            }
            bootstrapFingerprints[i] = fingerprint;
            isSigner[signer] = true;
            signerIndex[signer] = signers.length + 1;
            signers.push(signer);
        }
        signerCount = signers.length;
        _validateThresholds(pauseThreshold_, unpauseThreshold_, registryThreshold_, governanceThreshold_, signerCount);
        pauseThreshold = pauseThreshold_;
        unpauseThreshold = unpauseThreshold_;
        registryThreshold = registryThreshold_;
        governanceThreshold = governanceThreshold_;
    }

    function workspaceId() external view returns (address) {
        return address(this);
    }

    function signerAt(uint256 index) external view returns (address) {
        return signers[index];
    }

    function signerEligibility(address signer)
        external
        view
        returns (bool member, bool currentEligible, bytes32 currentFingerprint)
    {
        member = isSigner[signer];
        if (!member) return (false, false, bytes32(0));
        (currentEligible, currentFingerprint) = _tryCurrentFingerprint(signer);
    }

    function pauseTargetCount() external view returns (uint256) {
        return pauseTargets.length;
    }

    function registryTargetCount() external view returns (uint256) {
        return registryTargets.length;
    }

    function pauseTargetAt(uint256 index) external view returns (address) {
        return pauseTargets[index];
    }

    function registryTargetAt(uint256 index) external view returns (address) {
        return registryTargets[index];
    }

    function propose(Action calldata action, uint64 expiry) external returns (bytes32 proposalId) {
        // Expiry uses the chain clock by design; execution never relies on client time.
        if (expiry <= block.timestamp || uint256(expiry) > block.timestamp + MAX_EXPIRY_SECONDS) {
            revert InvalidExpiry();
        }
        _validateAction(action);
        uint8 required = _required(action);
        uint256 nonce = nextNonce++;
        bytes32 actionHash = keccak256(abi.encode(action));
        proposalId =
            keccak256(abi.encode(block.chainid, address(this), policyEpoch, nonce, expiry, msg.sender, actionHash));
        Proposal storage p = proposals[proposalId];
        p.proposer = msg.sender;
        p.nonce = nonce;
        p.expiry = expiry;
        p.epoch = policyEpoch;
        p.required = required;
        p.status = Status.Pending;
        p.action = action;
        emit ProposalCreated(proposalId, nonce, msg.sender, expiry, required, actionHash);
    }

    function approvalMessage(bytes32 proposalId, address signer) public view returns (bytes memory) {
        Proposal storage p = proposals[proposalId];
        if (p.status == Status.None) revert UnknownProposal();
        if (!isSigner[signer]) revert UnauthorizedSigner();
        bytes32 fingerprint = keccak256(_currentPubkey(signer));
        return abi.encodePacked(
            QORE_PREFIX, _messageHeader(proposalId, p, signer, fingerprint), _messageAction(p.action), _messageTail(p)
        );
    }

    function _messageHeader(bytes32 proposalId, Proposal storage p, address signer, bytes32 fingerprint)
        private
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            "ORRIV_APPROVAL_V1\nchain=qorechain-diana\nevm_chain_id=9800\nworkspace_utf8_hex=0x",
            _hexBytes(bytes(workspaceName)),
            "\nworkspace_id=",
            _addressText(address(this)),
            "\nguard=",
            _addressText(address(this)),
            "\nexecutor=",
            _addressText(authorizedExecutor),
            "\nproposal=0x",
            _hex32(proposalId),
            "\nproposer=",
            _addressText(p.proposer),
            "\napproved_by=",
            _addressText(signer),
            "\nkey_fingerprint=0x",
            _hex32(fingerprint),
            "\npolicy_epoch=",
            _decimalText(p.epoch)
        );
    }

    function _messageAction(Action storage a) private view returns (bytes memory) {
        return abi.encodePacked(
            "\nkind=",
            _kindText(a.kind),
            "\ntarget=",
            _addressText(a.target),
            "\naccount=",
            _addressText(a.account),
            "\nflag=",
            a.flag ? "true" : "false",
            "\nthreshold_kind=",
            _decimalText(uint8(a.thresholdKind)),
            "\nthreshold=",
            _decimalText(a.threshold),
            "\nsigner=",
            _addressText(a.signer),
            "\nreplacement=",
            _addressText(a.replacement),
            "\ncancel_proposal=0x",
            _hex32(a.cancelProposal),
            "\nexpected_key_fingerprint=0x",
            _hex32(a.expectedFingerprint),
            "\nexpected_target_codehash=0x",
            _hex32(a.expectedTargetCodeHash)
        );
    }

    function _messageTail(Proposal storage p) private view returns (bytes memory) {
        return abi.encodePacked("\nnonce=", _decimalText(p.nonce), "\nexpiry_unix=", _decimalText(p.expiry));
    }

    function approve(bytes32 proposalId, address signer, bytes calldata signature) external nonReentrant {
        Proposal storage p = proposals[proposalId];
        if (p.status == Status.None) revert UnknownProposal();
        if (p.status != Status.Pending) revert WrongStatus();
        if (block.timestamp > p.expiry) revert Expired();
        if (p.epoch != policyEpoch) revert StaleApproval();
        if (!isSigner[signer]) revert UnauthorizedSigner();
        if (signature.length != SIGNATURE_LENGTH) revert InvalidKey();
        if (approvalFingerprint[proposalId][signer] != bytes32(0)) revert DuplicateApproval();
        bytes memory key = _currentPubkey(signer);
        bytes32 fingerprint = keccak256(key);
        for (uint256 i; i < signerCount; ++i) {
            address prior = signers[i];
            bytes32 priorFp = approvalFingerprint[proposalId][prior];
            if (priorFp != bytes32(0) && priorFp == fingerprint) revert DuplicateKey();
        }
        if (!VERIFIER.pqcVerify(key, signature, approvalMessage(proposalId, signer))) revert InvalidSignature();
        approvalFingerprint[proposalId][signer] = fingerprint;
        ++p.approvals;
        emit ApprovalRecorded(proposalId, signer, fingerprint, p.approvals);
    }

    function execute(bytes32 proposalId) external nonReentrant {
        if (msg.sender != authorizedExecutor) revert Unauthorized();
        Proposal storage p = proposals[proposalId];
        if (p.status == Status.None) revert UnknownProposal();
        if (p.status != Status.Pending) revert WrongStatus();
        if (block.timestamp > p.expiry) revert Expired();
        if (p.epoch != policyEpoch) revert StaleApproval();
        if (p.approvals < p.required) revert InsufficientApprovals();
        _checkApprovalKeys(proposalId);
        p.status = Status.Executed;
        _executeAction(p.action);
        emit ProposalExecuted(proposalId, p.action.kind, p.action.target);
    }

    function withdraw(bytes32 proposalId) external {
        Proposal storage p = proposals[proposalId];
        if (p.status == Status.None) revert UnknownProposal();
        if (p.status != Status.Pending || p.proposer != msg.sender) revert Unauthorized();
        p.status = Status.Cancelled;
        emit ProposalCancelled(proposalId, msg.sender);
    }

    function proposalStatus(bytes32 proposalId) external view returns (Status) {
        return proposals[proposalId].status;
    }

    function proposal(bytes32 proposalId) external view returns (Proposal memory) {
        if (proposals[proposalId].status == Status.None) revert UnknownProposal();
        return proposals[proposalId];
    }

    function _executeAction(Action storage a) private {
        if (a.kind == Kind.Pause || a.kind == Kind.Unpause) {
            _checkTarget(a.target, false);
            PauseTarget(a.target).setPaused(a.kind == Kind.Pause);
        } else if (a.kind == Kind.SetEntry) {
            _checkTarget(a.target, true);
            RegistryTarget(a.target).setEntry(a.account, a.flag);
        } else if (a.kind == Kind.RegisterPauseTarget) {
            if (a.target.codehash != a.expectedTargetCodeHash) revert TargetNotWired();
            _verifyTarget(a.target, false);
            isPauseTarget[a.target] = true;
            targetCodeHash[a.target] = a.target.codehash;
            pauseTargets.push(a.target);
            ++policyEpoch;
            emit TargetRegistered(a.target, a.kind, a.target.codehash);
        } else if (a.kind == Kind.RegisterRegistryTarget) {
            if (a.target.codehash != a.expectedTargetCodeHash) revert TargetNotWired();
            _verifyTarget(a.target, true);
            isRegistryTarget[a.target] = true;
            targetCodeHash[a.target] = a.target.codehash;
            registryTargets.push(a.target);
            ++policyEpoch;
            emit TargetRegistered(a.target, a.kind, a.target.codehash);
        } else if (a.kind == Kind.SetThreshold) {
            if (a.thresholdKind == ThresholdKind.Pause) pauseThreshold = a.threshold;
            else if (a.thresholdKind == ThresholdKind.Unpause) unpauseThreshold = a.threshold;
            else if (a.thresholdKind == ThresholdKind.Registry) registryThreshold = a.threshold;
            else governanceThreshold = a.threshold;
            ++policyEpoch;
            emit ThresholdChanged(a.thresholdKind, a.threshold, policyEpoch);
        } else if (a.kind == Kind.AddSigner) {
            if (isSigner[a.signer]) revert SignerExists();
            if (signerCount == MAX_SIGNERS) revert SignerLimit();
            bytes memory key = _uniqueCurrentPubkey(a.signer, address(0));
            if (keccak256(key) != a.expectedFingerprint) revert StaleApproval();
            isSigner[a.signer] = true;
            signerIndex[a.signer] = signers.length + 1;
            signers.push(a.signer);
            ++signerCount;
            ++policyEpoch;
            emit SignerSetChanged(a.signer, true, keccak256(key));
        } else if (a.kind == Kind.RemoveSigner) {
            _removeSigner(a.signer);
        } else if (a.kind == Kind.ReplaceSigner) {
            if (!isSigner[a.signer]) revert SignerMissing();
            if (isSigner[a.replacement]) revert SignerExists();
            bytes memory key = _uniqueCurrentPubkey(a.replacement, a.signer);
            if (keccak256(key) != a.expectedFingerprint) revert StaleApproval();
            uint256 index = signerIndex[a.signer] - 1;
            signers[index] = a.replacement;
            delete signerIndex[a.signer];
            signerIndex[a.replacement] = index + 1;
            isSigner[a.signer] = false;
            isSigner[a.replacement] = true;
            ++policyEpoch;
            emit SignerSetChanged(a.signer, false, bytes32(0));
            emit SignerSetChanged(a.replacement, true, keccak256(key));
        } else if (a.kind == Kind.Cancel) {
            Proposal storage victim = proposals[a.cancelProposal];
            if (victim.status != Status.Pending) revert WrongStatus();
            victim.status = Status.Cancelled;
            emit ProposalCancelled(a.cancelProposal, address(this));
        } else {
            revert InvalidAction();
        }
    }

    function _removeSigner(address signer) private {
        if (!isSigner[signer]) revert SignerMissing();
        uint256 nextCount = signerCount - 1;
        _validateThresholds(pauseThreshold, unpauseThreshold, registryThreshold, governanceThreshold, nextCount);
        uint256 index = signerIndex[signer] - 1;
        address last = signers[signers.length - 1];
        signers[index] = last;
        signerIndex[last] = index + 1;
        signers.pop();
        delete signerIndex[signer];
        isSigner[signer] = false;
        signerCount = nextCount;
        ++policyEpoch;
        emit SignerSetChanged(signer, false, bytes32(0));
    }

    function _validateAction(Action calldata a) private view {
        if (a.kind == Kind.Pause || a.kind == Kind.Unpause) {
            if (
                !isPauseTarget[a.target] || a.account != address(0) || a.flag || a.thresholdKind != ThresholdKind.Pause
                    || a.threshold != 0 || a.signer != address(0) || a.replacement != address(0)
                    || a.cancelProposal != bytes32(0) || a.expectedFingerprint != bytes32(0)
                    || a.expectedTargetCodeHash != bytes32(0)
            ) revert InvalidAction();
            _checkTarget(a.target, false);
        } else if (a.kind == Kind.SetEntry) {
            if (
                !isRegistryTarget[a.target] || a.account == address(0) || a.thresholdKind != ThresholdKind.Pause
                    || a.threshold != 0 || a.signer != address(0) || a.replacement != address(0)
                    || a.cancelProposal != bytes32(0) || a.expectedFingerprint != bytes32(0)
                    || a.expectedTargetCodeHash != bytes32(0)
            ) revert InvalidAction();
            _checkTarget(a.target, true);
        } else if (a.kind == Kind.RegisterPauseTarget || a.kind == Kind.RegisterRegistryTarget) {
            if (
                a.target == address(0) || a.account != address(0) || a.flag || a.thresholdKind != ThresholdKind.Pause
                    || a.threshold != 0 || a.signer != address(0) || a.replacement != address(0)
                    || a.cancelProposal != bytes32(0) || a.expectedFingerprint != bytes32(0)
            ) revert InvalidAction();
            if (a.expectedTargetCodeHash == bytes32(0) || a.expectedTargetCodeHash != a.target.codehash) {
                revert TargetNotWired();
            }
            if (
                a.kind == Kind.RegisterPauseTarget
                    && (isPauseTarget[a.target] || pauseTargets.length >= MAX_TARGETS_PER_KIND)
            ) revert DuplicateTarget();
            if (
                a.kind == Kind.RegisterRegistryTarget
                    && (isRegistryTarget[a.target] || registryTargets.length >= MAX_TARGETS_PER_KIND)
            ) revert DuplicateTarget();
        } else if (a.kind == Kind.SetThreshold) {
            if (
                a.thresholdKind > ThresholdKind.Governance || a.threshold == 0 || a.threshold > signerCount
                    || a.target != address(0) || a.account != address(0) || a.signer != address(0)
                    || a.replacement != address(0) || a.cancelProposal != bytes32(0) || a.flag
                    || a.expectedFingerprint != bytes32(0) || a.expectedTargetCodeHash != bytes32(0)
            ) revert InvalidThreshold();
            if (
                (a.thresholdKind == ThresholdKind.Governance
                        && (a.threshold < pauseThreshold
                            || a.threshold < unpauseThreshold
                            || a.threshold < registryThreshold))
                    || (a.thresholdKind != ThresholdKind.Governance && governanceThreshold < a.threshold)
            ) revert InvalidThreshold();
        } else if (a.kind == Kind.AddSigner) {
            if (
                a.signer == address(0) || a.target != address(0) || a.account != address(0)
                    || a.replacement != address(0) || a.cancelProposal != bytes32(0) || signerCount >= MAX_SIGNERS
                    || isSigner[a.signer] || a.flag || a.threshold != 0 || a.thresholdKind != ThresholdKind.Pause
                    || a.expectedFingerprint == bytes32(0) || a.expectedTargetCodeHash != bytes32(0)
            ) revert InvalidAction();
            if (keccak256(_currentPubkey(a.signer)) != a.expectedFingerprint) revert StaleApproval();
        } else if (a.kind == Kind.RemoveSigner) {
            if (
                !isSigner[a.signer] || a.target != address(0) || a.account != address(0) || a.replacement != address(0)
                    || a.cancelProposal != bytes32(0) || a.flag || a.threshold != 0
                    || a.thresholdKind != ThresholdKind.Pause || a.expectedFingerprint != bytes32(0)
                    || a.expectedTargetCodeHash != bytes32(0)
            ) revert InvalidAction();
            if (signerCount <= 2 || governanceThreshold > signerCount - 1) revert QuorumWouldBeUnreachable();
        } else if (a.kind == Kind.ReplaceSigner) {
            if (
                !isSigner[a.signer] || a.replacement == address(0) || a.replacement == a.signer
                    || isSigner[a.replacement] || a.target != address(0) || a.account != address(0)
                    || a.cancelProposal != bytes32(0) || a.flag || a.threshold != 0
                    || a.thresholdKind != ThresholdKind.Pause || a.expectedFingerprint == bytes32(0)
                    || a.expectedTargetCodeHash != bytes32(0)
            ) revert InvalidAction();
            if (keccak256(_currentPubkey(a.replacement)) != a.expectedFingerprint) revert StaleApproval();
        } else if (a.kind == Kind.Cancel) {
            if (
                a.cancelProposal == bytes32(0) || proposals[a.cancelProposal].status != Status.Pending
                    || a.target != address(0) || a.account != address(0) || a.signer != address(0)
                    || a.replacement != address(0) || a.flag || a.threshold != 0
                    || a.thresholdKind != ThresholdKind.Pause || a.expectedFingerprint != bytes32(0)
                    || a.expectedTargetCodeHash != bytes32(0)
            ) revert InvalidAction();
        } else {
            revert InvalidAction();
        }
    }

    function _required(Action calldata a) private view returns (uint8) {
        if (a.kind == Kind.Pause) return pauseThreshold;
        if (a.kind == Kind.Unpause) return unpauseThreshold;
        if (a.kind == Kind.SetEntry) return registryThreshold;
        return governanceThreshold;
    }

    function _checkTarget(address target, bool registryKind) private view {
        if (registryKind ? !isRegistryTarget[target] : !isPauseTarget[target]) revert TargetNotRegistered();
        if (target.codehash != targetCodeHash[target]) revert TargetNotWired();
        _verifyTarget(target, registryKind);
    }

    function _verifyTarget(address target, bool registryKind) private view {
        if (target.code.length == 0) revert TargetNotWired();
        (bool ok, bytes memory data) = target.staticcall(abi.encodeWithSignature("guard()"));
        if (!ok || data.length != 32 || abi.decode(data, (address)) != address(this)) revert TargetNotWired();
        bytes4 selector = registryKind ? RegistryTarget.setEntry.selector : PauseTarget.setPaused.selector;
        if (target.code.length == 0 || selector == bytes4(0)) revert TargetNotWired();
        // Require the target's typed read surface as well as immutable guard wiring.
        bytes memory readCall = registryKind
            ? abi.encodeWithSignature("isEntryEnabled(address)", address(1))
            : abi.encodeWithSignature("paused()");
        (ok, data) = target.staticcall(readCall);
        if (!ok || data.length != 32) revert TargetNotWired();
    }

    function _checkApprovalKeys(bytes32 id) private view {
        bytes32[] memory validFingerprints = new bytes32[](signerCount);
        uint256 valid = 0;
        for (uint256 i; i < signerCount; ++i) {
            address signer = signers[i];
            bytes32 approved = approvalFingerprint[id][signer];
            if (approved == bytes32(0)) continue;
            // At most MAX_SIGNERS (16) registry reads are needed to revalidate this quorum.
            (bool currentValid, bytes32 current) = _tryCurrentFingerprint(signer);
            if (!currentValid) continue;
            if (current != approved) continue;
            bool alreadyCounted = false;
            for (uint256 j; j < valid; ++j) {
                if (validFingerprints[j] == current) alreadyCounted = true;
            }
            if (alreadyCounted) continue;
            validFingerprints[valid] = current;
            ++valid;
        }
        if (valid < proposals[id].required) revert InsufficientApprovals();
    }

    function _tryCurrentFingerprint(address account) private view returns (bool valid, bytes32 fingerprint) {
        (bool ok, bytes memory result) =
            address(REGISTRY).staticcall(abi.encodeWithSelector(IQorePQCGuard.pqcKeyStatus.selector, account));
        // Strictly validate the fixed ML-DSA-87 ABI response before decoding it.
        if (!ok || result.length != 2752) return (false, bytes32(0));
        uint256 registeredWord;
        uint256 algorithmWord;
        uint256 keyOffset;
        uint256 possessionWord;
        uint256 keyLength;
        assembly {
            registeredWord := mload(add(result, 32))
            algorithmWord := mload(add(result, 64))
            keyOffset := mload(add(result, 96))
            possessionWord := mload(add(result, 128))
            keyLength := mload(add(result, 160))
        }
        if (
            registeredWord != 1 || algorithmWord != ML_DSA_87 || keyOffset != 128 || possessionWord != 1
                || keyLength != PUBLIC_KEY_LENGTH
        ) return (false, bytes32(0));
        // The validated offset/length/flags make this canonical ABI decode safe.
        (bool decodedRegistered, uint8 decodedAlgorithm, bytes memory key, bool decodedPossession) =
            abi.decode(result, (bool, uint8, bytes, bool));
        if (!decodedRegistered || decodedAlgorithm != ML_DSA_87 || !decodedPossession) return (false, bytes32(0));
        return (true, keccak256(key));
    }

    function _currentPubkey(address account) private view returns (bytes memory key) {
        (bool registered, uint8 algorithmId, bytes memory publicKey, bool possessionProven) =
            REGISTRY.pqcKeyStatus(account);
        if (!registered || algorithmId != ML_DSA_87 || !possessionProven || publicKey.length != PUBLIC_KEY_LENGTH) {
            revert InvalidKey();
        }
        return publicKey;
    }

    function _uniqueCurrentPubkey(address account, address exceptSigner) private view returns (bytes memory key) {
        key = _currentPubkey(account);
        bytes32 fingerprint = keccak256(key);
        for (uint256 i; i < signerCount; ++i) {
            address existing = signers[i];
            if (existing != exceptSigner && keccak256(_currentPubkey(existing)) == fingerprint) revert DuplicateKey();
        }
    }

    function _validateThresholds(uint8 p, uint8 u, uint8 r, uint8 g, uint256 count) private pure {
        if (
            count < 2 || p == 0 || u == 0 || r == 0 || g == 0 || p > count || u > count || r > count || g > count
                || g < p || g < u || g < r
        ) revert InvalidThreshold();
    }

    function _validWorkspaceName(bytes memory value) private pure returns (bool) {
        if (value.length == 0 || value.length > MAX_WORKSPACE_NAME_BYTES) return false;
        uint256 i;
        while (i < value.length) {
            uint8 lead = uint8(value[i]);
            uint256 width;
            uint32 codepoint;
            if (lead <= 0x7f) {
                width = 1;
                codepoint = lead;
            } else if (lead >= 0xc2 && lead <= 0xdf) {
                width = 2;
                codepoint = uint32(lead & 0x1f);
            } else if (lead >= 0xe0 && lead <= 0xef) {
                width = 3;
                codepoint = uint32(lead & 0x0f);
            } else if (lead >= 0xf0 && lead <= 0xf4) {
                width = 4;
                codepoint = uint32(lead & 0x07);
            } else {
                return false;
            }
            if (i + width > value.length) return false;
            for (uint256 j = 1; j < width; ++j) {
                uint8 continuation = uint8(value[i + j]);
                if ((continuation & 0xc0) != 0x80) return false;
                codepoint = (codepoint << 6) | uint32(continuation & 0x3f);
            }
            if (
                (width == 3 && codepoint < 0x800) || (width == 4 && codepoint < 0x10000)
                    || (codepoint >= 0xd800 && codepoint <= 0xdfff) || codepoint > 0x10ffff
            ) return false;
            if (
                codepoint <= 0x1f || (codepoint >= 0x7f && codepoint <= 0x9f) || codepoint == 0x2028
                    || codepoint == 0x2029 || codepoint == 0x061c || codepoint == 0x200e || codepoint == 0x200f
                    || (codepoint >= 0x202a && codepoint <= 0x202e) || (codepoint >= 0x2066 && codepoint <= 0x2069)
            ) return false;
            i += width;
        }
        return true;
    }

    function _hexBytes(bytes memory value) private pure returns (bytes memory out) {
        bytes16 hexDigits = "0123456789abcdef";
        out = new bytes(value.length * 2);
        for (uint256 i; i < value.length; ++i) {
            uint8 b = uint8(value[i]);
            out[2 * i] = hexDigits[b >> 4];
            out[2 * i + 1] = hexDigits[b & 0x0f];
        }
    }

    function _addressText(address a) private pure returns (bytes memory) {
        return abi.encodePacked("0x", _hexAddress(a));
    }

    function _hexAddress(address a) private pure returns (bytes memory out) {
        bytes16 h = "0123456789abcdef";
        out = new bytes(40);
        uint160 v = uint160(a);
        for (uint256 i; i < 40; ++i) {
            out[39 - i] = h[v & 0xf];
            v >>= 4;
        }
    }

    function _hex32(bytes32 v) private pure returns (bytes memory out) {
        bytes16 h = "0123456789abcdef";
        out = new bytes(64);
        for (uint256 i; i < 64; ++i) {
            out[63 - i] = h[uint8(uint256(v) & 0xf)];
            v >>= 4;
        }
    }

    function _decimalText(uint256 v) private pure returns (bytes memory out) {
        if (v == 0) return "0";
        uint256 n = v;
        uint256 len;
        while (n != 0) {
            ++len;
            n /= 10;
        }
        out = new bytes(len);
        while (v != 0) {
            out[--len] = bytes1(uint8(48 + v % 10));
            v /= 10;
        }
    }

    function _kindText(Kind k) private pure returns (bytes memory) {
        if (k == Kind.Pause) return "pause";
        if (k == Kind.Unpause) return "unpause";
        if (k == Kind.SetEntry) return "setEntry(address,bool)";
        if (k == Kind.RegisterPauseTarget) return "registerPauseTarget";
        if (k == Kind.RegisterRegistryTarget) return "registerRegistryTarget";
        if (k == Kind.SetThreshold) return "setThreshold";
        if (k == Kind.AddSigner) return "addSigner";
        if (k == Kind.RemoveSigner) return "removeSigner";
        if (k == Kind.ReplaceSigner) return "replaceSigner";
        return "cancel";
    }
}
