// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OrrivGuard} from "../src/OrrivGuard.sol";
import {PauseTarget} from "../src/targets/PauseTarget.sol";
import {RegistryTarget} from "../src/targets/RegistryTarget.sol";

interface VmGuard {
    function prank(address) external;
    function warp(uint256) external;
    function chainId(uint256) external;
    function mockCall(address, bytes calldata, bytes calldata) external;
    function expectRevert() external;
    function etch(address, bytes calldata) external;
}

contract RevertingPauseTarget {
    address public immutable guard;
    bool public paused;

    constructor(address guard_) {
        guard = guard_;
    }

    function setPaused(bool) external pure {
        revert("target failure");
    }
}

contract OrrivGuardTest {
    VmGuard private constant vm = VmGuard(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant A = address(0xA11CE);
    address private constant B = address(0xB0B);
    address private constant C = address(0xC0FFEE);
    address private constant D = address(0xD00D);
    address private constant EXECUTOR = address(0xE0);
    OrrivGuard private guard;
    PauseTarget private pause;
    RegistryTarget private registry;

    function setUp() public {
        vm.chainId(9800);
        _mockSigner(A, bytes32(uint256(1)));
        _mockSigner(B, bytes32(uint256(2)));
        address[] memory signers = new address[](2);
        signers[0] = A;
        signers[1] = B;
        guard = new OrrivGuard("Orriv test", EXECUTOR, signers, 1, 2, 2, 2);
        pause = new PauseTarget(address(guard));
        registry = new RegistryTarget(address(guard));
    }

    function testWorkspaceIdentityAndAtomicInitialPolicy() public view {
        require(guard.workspaceId() == address(guard), "workspace id must be guard");
        require(keccak256(bytes(guard.workspaceName())) == keccak256(bytes("Orriv test")), "name not stored");
        require(guard.signerCount() == 2 && guard.isSigner(A) && guard.isSigner(B), "bootstrap signer set wrong");
        require(guard.pauseThreshold() == 1, "pause threshold wrong");
        require(guard.unpauseThreshold() == 2, "unpause threshold wrong");
        require(guard.registryThreshold() == 2 && guard.governanceThreshold() == 2, "protected thresholds wrong");
        require(guard.policyEpoch() == 0, "bootstrap should start at epoch zero");
        (bool member, bool eligible, bytes32 fingerprint) = guard.signerEligibility(A);
        require(
            member && eligible && fingerprint == keccak256(abi.encodePacked(bytes32(uint256(1)), new bytes(2560))),
            "live signer status missing"
        );
    }

    function testTypedProposalMessageBindsCanonicalActionAndExpiry() public {
        _registerTargets();
        OrrivGuard.Action memory action = _pauseAction(true);
        bytes32 id = _propose(action, uint64(block.timestamp + 100));
        bytes memory msgA = guard.approvalMessage(id, A);
        require(_contains(msgA, bytes("qorechain-msg-v1|qorechain-diana|ORRIV_APPROVAL_V1")), "missing QoreSign domain");
        require(_contains(msgA, bytes("kind=pause")), "action is not human readable");
        require(_contains(msgA, bytes("proposal=")), "proposal identity omitted");
        require(_contains(msgA, bytes("executor=0x")), "executor omitted");
        require(_contains(msgA, bytes("expiry_unix=")), "expiry omitted");
        require(_contains(msgA, bytes("approved_by=0x")), "approval identity omitted");
        require(_contains(msgA, bytes("key_fingerprint=0x")), "registered key context omitted");
        require(
            _contains(msgA, bytes("workspace_utf8_hex=0x4f727269762074657374")),
            "workspace name not canonically encoded"
        );
        require(!_contains(msgA, bytes("\nworkspace=Orriv test")), "raw workspace name remains in signed text");
    }

    function testWorkspaceNamePreservesExactUnicodeBytesInPrintableApprovalMessage() public {
        string memory name = unicode"東京 👩‍🚀";
        OrrivGuard unicodeGuard = _deployWithName(name);
        OrrivGuard.Action memory action = _thresholdAction(OrrivGuard.ThresholdKind.Pause, 1);
        bytes32 id = unicodeGuard.propose(action, uint64(block.timestamp + 100));
        bytes memory message = unicodeGuard.approvalMessage(id, A);
        require(
            _contains(message, bytes("workspace_utf8_hex=0xe69db1e4baac20f09f91a9e2808df09f9a80")),
            "CJK, emoji, or ZWJ bytes changed"
        );
        _requirePrintable(message);
    }

    function testWorkspaceNameUsesExactBytesWithoutUnicodeNormalization() public {
        OrrivGuard composed = _deployWithName(unicode"é");
        OrrivGuard decomposed = _deployWithName(unicode"é");
        OrrivGuard.Action memory action = _thresholdAction(OrrivGuard.ThresholdKind.Pause, 1);
        bytes32 composedId = composed.propose(action, uint64(block.timestamp + 100));
        bytes32 decomposedId = decomposed.propose(action, uint64(block.timestamp + 100));
        require(
            _contains(composed.approvalMessage(composedId, A), bytes("workspace_utf8_hex=0xc3a9")),
            "precomposed UTF-8 bytes changed"
        );
        require(
            _contains(decomposed.approvalMessage(decomposedId, A), bytes("workspace_utf8_hex=0x65cc81")),
            "decomposed UTF-8 bytes changed"
        );
    }

    function testWorkspaceNameRejectsInvalidUtf8ControlsAndBidiOverrides() public {
        _expectInvalidNameBytes(hex"c080"); // overlong NUL
        _expectInvalidNameBytes(hex"80"); // continuation byte without a lead
        _expectInvalidNameBytes(hex"eda080"); // UTF-16 surrogate
        _expectInvalidNameBytes(hex"e282"); // truncated sequence
        _expectInvalidNameBytes(hex"f4908080"); // above U+10FFFF
        _expectInvalidNameBytes(hex"00"); // NUL
        _expectInvalidName(string(hex"4f0a72726976")); // newline
        _expectInvalidNameBytes(hex"7f"); // DEL
        _expectInvalidNameBytes(hex"c280"); // C1 control U+0080
        _expectInvalidNameBytes(hex"c29f"); // C1 control U+009F
        _expectInvalidNameBytes(hex"d89c"); // U+061C
        _expectInvalidNameBytes(hex"e2808e"); // U+200E
        _expectInvalidNameBytes(hex"e2808f"); // U+200F
        _expectInvalidNameBytes(hex"e280aa"); // U+202A
        _expectInvalidNameBytes(hex"e280ab"); // U+202B
        _expectInvalidNameBytes(hex"e280ac"); // U+202C
        _expectInvalidNameBytes(hex"e280ad"); // U+202D
        _expectInvalidNameBytes(hex"e280ae"); // bidi override U+202E
        _expectInvalidNameBytes(hex"e281a6"); // U+2066
        _expectInvalidNameBytes(hex"e281a9"); // U+2069
        _expectInvalidNameBytes(hex"e280a8"); // line separator U+2028
        _expectInvalidNameBytes(hex"e280a9"); // paragraph separator U+2029
    }

    function testWorkspaceNameAcceptsExactly1024Utf8BytesAndMessageStaysWithinSignerLimit() public {
        bytes memory nameBytes = new bytes(1024);
        for (uint256 i; i < nameBytes.length; ++i) {
            nameBytes[i] = 0x78;
        }
        OrrivGuard maxNameGuard = _deployWithName(string(nameBytes));
        _mockSigner(C, bytes32(uint256(3)));
        OrrivGuard.Action memory action = _replaceSignerAction(A, C, keccak256(_publicKey(3)));
        bytes32 id = maxNameGuard.propose(action, uint64(block.timestamp + 100));
        bytes memory message = maxNameGuard.approvalMessage(id, A);
        require(_contains(message, bytes("workspace_utf8_hex=0x")), "encoded workspace field missing");
        require(message.length <= 3268, "max-formula message exceeds calculated bound");
        require(message.length <= 4096, "maximum approval message exceeds local signer limit");
        _requirePrintable(message);
    }

    function testWorkspaceNameRejectsMoreThan1024Utf8Bytes() public {
        bytes memory nameBytes = new bytes(1025);
        for (uint256 i; i < nameBytes.length; ++i) {
            nameBytes[i] = 0x78;
        }
        _expectInvalidName(string(nameBytes));
    }

    function testExecutorCanExecuteOnlyAfterDistinctRegisteredApprovals() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        _mockSigner(A, bytes32(uint256(1)));
        _mockSigner(B, bytes32(uint256(2)));
        _mockVerify(A, id, bytes32(uint256(1)), true);
        guard.approve(id, A, _signature(1));
        _mockVerify(B, id, bytes32(uint256(2)), true);
        guard.approve(id, B, _signature(2));
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(pause.paused(), "typed target did not change");
        require(guard.proposalStatus(id) == OrrivGuard.Status.Executed, "proposal not terminal");
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
    }

    function testAnyAccountCanProposeButOnlyFixedExecutorExecutes() public {
        _registerTargets();
        vm.prank(C);
        bytes32 id = guard.propose(_pauseAction(true), uint64(block.timestamp + 100));
        vm.expectRevert();
        vm.prank(C);
        guard.execute(id);
        require(guard.proposalStatus(id) == OrrivGuard.Status.Pending, "unauthorized executor attempt mutated proposal");
    }

    function testUnregisteredTargetCannotBeCalledAndDirectBypassIsDenied() public {
        vm.expectRevert();
        vm.prank(C);
        guard.propose(_pauseAction(true), uint64(block.timestamp + 100));
        vm.expectRevert();
        vm.prank(C);
        pause.setPaused(true);
        require(!pause.paused(), "direct bypass changed target");
    }

    function testProposalCannotExecuteAfterExpiryOrWithoutQuorum() public {
        _registerTargets();
        uint64 expiry = uint64(block.timestamp + 10);
        bytes32 id = _propose(_pauseAction(true), expiry);
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        vm.warp(expiry + 1);
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
    }

    function testProposerCanWithdrawOwnPendingProposal() public {
        _registerTargets();
        vm.prank(C);
        bytes32 id = guard.propose(_pauseAction(true), uint64(block.timestamp + 100));
        vm.expectRevert();
        vm.prank(B);
        guard.withdraw(id);
        vm.prank(C);
        guard.withdraw(id);
        require(guard.proposalStatus(id) == OrrivGuard.Status.Cancelled, "withdrawal not recorded");
    }

    function testConstructorRejectsSamePublicKeyForTwoSignerAddresses() public {
        _mockSigner(B, bytes32(uint256(1)));
        address[] memory signers = new address[](2);
        signers[0] = A;
        signers[1] = B;
        vm.expectRevert();
        new OrrivGuard("duplicate keys", EXECUTOR, signers, 1, 2, 2, 2);
    }

    function testMalformedRegistryResponseIsNotEligible() public {
        vm.mockCall(address(0xa02), abi.encodeWithSignature("pqcKeyStatus(address)", A), hex"01020304");
        (bool member, bool eligible, bytes32 fingerprint) = guard.signerEligibility(A);
        require(member && !eligible && fingerprint == bytes32(0), "malformed registry response was trusted");
    }

    function testApprovalRejectsMissingUnprovenWrongAlgorithmAndWrongLengthKeys() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));

        vm.mockCall(
            address(0xa02),
            abi.encodeWithSignature("pqcKeyStatus(address)", A),
            abi.encode(false, uint8(1), _publicKey(1), true)
        );
        vm.expectRevert();
        guard.approve(id, A, _signature(1));

        vm.mockCall(
            address(0xa02),
            abi.encodeWithSignature("pqcKeyStatus(address)", A),
            abi.encode(true, uint8(1), _publicKey(1), false)
        );
        vm.expectRevert();
        guard.approve(id, A, _signature(1));

        vm.mockCall(
            address(0xa02),
            abi.encodeWithSignature("pqcKeyStatus(address)", A),
            abi.encode(true, uint8(2), _publicKey(1), true)
        );
        vm.expectRevert();
        guard.approve(id, A, _signature(1));

        vm.mockCall(
            address(0xa02),
            abi.encodeWithSignature("pqcKeyStatus(address)", A),
            abi.encode(true, uint8(1), new bytes(2559), true)
        );
        vm.expectRevert();
        guard.approve(id, A, _signature(1));

        require(guard.approvalFingerprint(id, A) == bytes32(0), "invalid key status recorded approval");
    }

    function testApprovalRejectsMalformedVerifierResultAndFalseVerification() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        bytes memory message = guard.approvalMessage(id, A);
        bytes memory key = _publicKey(1);
        bytes memory signature = _signature(1);

        _mockVerifier(key, signature, message, hex"01");
        vm.expectRevert();
        guard.approve(id, A, signature);

        _mockVerifier(key, signature, message, abi.encode(false));
        vm.expectRevert();
        guard.approve(id, A, signature);
        require(guard.approvalFingerprint(id, A) == bytes32(0), "failed verifier result recorded approval");
    }

    function testSignatureForAlteredActionOrDomainIsNotAccepted() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        bytes memory message = guard.approvalMessage(id, A);
        bytes memory signature = _signature(1);
        bytes memory key = _publicKey(1);

        bytes memory alteredAction = _replaceBytes(message, bytes("kind=pause"), bytes("kind=unpause"));
        _mockVerifier(key, signature, alteredAction, abi.encode(true));
        vm.expectRevert();
        guard.approve(id, A, signature);

        bytes memory alteredDomain = _replaceBytes(message, bytes("qorechain-diana"), bytes("qorechain-other"));
        _mockVerifier(key, signature, alteredDomain, abi.encode(true));
        vm.expectRevert();
        guard.approve(id, A, signature);
        require(guard.approvalFingerprint(id, A) == bytes32(0), "altered message signature was accepted");
    }

    function testSignatureForAnotherGuardIsNotAccepted() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        address[] memory signers = new address[](2);
        signers[0] = A;
        signers[1] = B;
        OrrivGuard other = new OrrivGuard("Other workspace", EXECUTOR, signers, 1, 2, 2, 2);
        OrrivGuard.Action memory otherAction;
        otherAction.kind = OrrivGuard.Kind.SetThreshold;
        otherAction.thresholdKind = OrrivGuard.ThresholdKind.Pause;
        otherAction.threshold = 1;
        bytes32 otherId = other.propose(otherAction, uint64(block.timestamp + 100));
        bytes memory otherMessage = other.approvalMessage(otherId, A);
        _mockVerifier(_publicKey(1), _signature(1), otherMessage, abi.encode(true));
        vm.expectRevert();
        guard.approve(id, A, _signature(1));
        require(guard.approvalFingerprint(id, A) == bytes32(0), "cross-guard signature was recorded");
    }

    function testDuplicateKeyCannotApproveTwiceUnderDifferentSignerAddresses() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        _mockVerify(A, id, bytes32(uint256(1)), true);
        guard.approve(id, A, _signature(1));
        vm.expectRevert();
        guard.approve(id, A, _signature(1));

        // Simulate a registry rotation that gives B the key already recorded for A.
        _mockSigner(B, bytes32(uint256(1)));
        bytes memory key = _publicKey(1);
        bytes memory message = guard.approvalMessage(id, B);
        _mockVerifier(key, _signature(2), message, abi.encode(true));
        vm.expectRevert();
        guard.approve(id, B, _signature(2));
        require(guard.approvalFingerprint(id, B) == bytes32(0), "duplicate key created second approval");
    }

    function testHypotheticalRegistryK1ToK2ToK1RotationResurrectsOldApproval() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        _mockVerify(A, id, bytes32(uint256(1)), true);
        guard.approve(id, A, _signature(1));

        bytes32 oldApproval = guard.approvalFingerprint(id, A);
        require(oldApproval == keccak256(_publicKey(1)), "initial K1 approval not recorded");

        // Hypothetical local registry behavior: its current-key response rotates K1 -> K2.
        // This mocks only the guard's registry boundary and makes no claim about Diana behavior.
        _mockSigner(A, bytes32(uint256(4)));
        (bool memberOnK2, bool eligibleOnK2, bytes32 currentK2) = guard.signerEligibility(A);
        require(memberOnK2 && eligibleOnK2 && currentK2 == keccak256(_publicKey(4)), "mock K2 not current");
        require(guard.approvalFingerprint(id, A) == oldApproval, "rotation unexpectedly erased stored approval");
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);

        // Hypothetical restoration K2 -> K1: matching the stored fingerprint makes the old
        // approval count again, so this one-approval pause proposal executes.
        _mockSigner(A, bytes32(uint256(1)));
        (bool memberOnRestoredK1, bool eligibleOnRestoredK1, bytes32 restoredK1) = guard.signerEligibility(A);
        require(memberOnRestoredK1 && eligibleOnRestoredK1 && restoredK1 == oldApproval, "mock K1 was not restored");
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(pause.paused(), "restored K1 did not satisfy old approval");
        require(guard.proposalStatus(id) == OrrivGuard.Status.Executed, "proposal did not execute after K1 restore");
    }

    function testBooleanFlagsAreScopedToTheirTypedActions() public {
        _registerTargets();
        OrrivGuard.Action memory noncanonicalPause = _pauseAction(true);
        noncanonicalPause.flag = true;
        vm.expectRevert();
        _propose(noncanonicalPause, uint64(block.timestamp + 100));

        OrrivGuard.Action memory entry;
        entry.kind = OrrivGuard.Kind.SetEntry;
        entry.target = address(registry);
        entry.account = address(0xE17);
        entry.flag = true;
        bytes32 id = _propose(entry, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(registry.isEntryEnabled(entry.account), "true registry flag was not applied");

        entry.flag = false;
        id = _propose(entry, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(!registry.isEntryEnabled(entry.account), "false registry flag was not applied");
    }

    function testExpiredCancelledAndStaleProposalsRejectNewApprovals() public {
        _registerTargets();
        uint64 expiry = uint64(block.timestamp + 10);
        bytes32 expired = _propose(_pauseAction(true), expiry);
        vm.warp(expiry + 1);
        vm.expectRevert();
        guard.approve(expired, A, _signature(1));
        require(guard.approvalFingerprint(expired, A) == bytes32(0), "expired approval was recorded");

        vm.warp(expiry + 2);
        vm.prank(C);
        bytes32 cancelled = guard.propose(_pauseAction(true), uint64(block.timestamp + 100));
        vm.prank(C);
        guard.withdraw(cancelled);
        vm.expectRevert();
        guard.approve(cancelled, A, _signature(1));

        bytes32 stale = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        OrrivGuard.Action memory threshold;
        threshold.kind = OrrivGuard.Kind.SetThreshold;
        threshold.thresholdKind = OrrivGuard.ThresholdKind.Pause;
        threshold.threshold = 2;
        bytes32 change = _propose(threshold, uint64(block.timestamp + 100));
        _approvePair(change);
        vm.prank(EXECUTOR);
        guard.execute(change);
        vm.expectRevert();
        guard.approve(stale, A, _signature(1));
        require(guard.approvalFingerprint(stale, A) == bytes32(0), "stale-epoch approval was recorded");
    }

    function testApprovalReplayAfterExecutionAndUnauthorizedWithdrawAreDenied() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        _approvePair(id);
        vm.expectRevert();
        vm.prank(B);
        guard.withdraw(id);
        vm.prank(EXECUTOR);
        guard.execute(id);
        vm.expectRevert();
        guard.approve(id, A, _signature(1));
        require(guard.proposalStatus(id) == OrrivGuard.Status.Executed, "replay changed terminal status");
    }

    function testStaleQuorumRaceRollsBackExecutionWithoutTargetMutation() public {
        _registerTargets();
        OrrivGuard.Action memory action;
        action.kind = OrrivGuard.Kind.SetEntry;
        action.target = address(registry);
        action.account = address(0xE17);
        action.flag = true;
        bytes32 id = _propose(action, uint64(block.timestamp + 100));
        _mockVerify(A, id, bytes32(uint256(1)), true);
        guard.approve(id, A, _signature(1));
        _mockVerify(B, id, bytes32(uint256(2)), true);
        guard.approve(id, B, _signature(2));
        _mockSigner(A, bytes32(uint256(4)));

        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(guard.proposalStatus(id) == OrrivGuard.Status.Pending, "failed quorum race terminalized proposal");
        require(!registry.isEntryEnabled(address(0xE17)), "failed quorum race mutated target");
    }

    function testMalformedPublicKeyResponseFailsClosedDuringApproval() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        vm.mockCall(address(0xa02), abi.encodeWithSignature("pqcKeyStatus(address)", A), hex"01020304");
        vm.expectRevert();
        guard.approve(id, A, _signature(1));
        require(guard.approvalFingerprint(id, A) == bytes32(0), "malformed key response recorded approval");
    }

    function testAddingExistingPublicKeyFingerprintIsRejectedAtomically() public {
        _mockSigner(C, bytes32(uint256(1)));
        OrrivGuard.Action memory action;
        action.kind = OrrivGuard.Kind.AddSigner;
        action.signer = C;
        action.expectedFingerprint = keccak256(abi.encodePacked(bytes32(uint256(1)), new bytes(2560)));
        bytes32 id = _propose(action, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(!guard.isSigner(C) && guard.signerCount() == 2, "duplicate-key addition mutated signer set");
    }

    function testCandidateKeyRotationAfterProposalRejectsSignerAddition() public {
        _mockSigner(C, bytes32(uint256(3)));
        OrrivGuard.Action memory action;
        action.kind = OrrivGuard.Kind.AddSigner;
        action.signer = C;
        action.expectedFingerprint = keccak256(abi.encodePacked(bytes32(uint256(3)), new bytes(2560)));
        bytes32 id = _propose(action, uint64(block.timestamp + 100));
        _approvePair(id);
        _mockSigner(C, bytes32(uint256(4)));
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(!guard.isSigner(C), "rotated candidate key was added without approved fingerprint");
    }

    function testKeyRotationBetweenReviewAndApprovalInvalidatesOldSignature() public {
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        bytes memory reviewed = guard.approvalMessage(id, A);
        _mockSigner(A, bytes32(uint256(4)));
        _mockVerify(A, id, bytes32(uint256(4)), false);
        require(
            keccak256(guard.approvalMessage(id, A)) != keccak256(reviewed), "review bytes did not bind key fingerprint"
        );
        vm.expectRevert();
        guard.approve(id, A, _signature(1));
        require(guard.approvalFingerprint(id, A) == bytes32(0), "rotated-key signature was recorded");
    }

    function testReplaceSignerIsAtomicAtTwoOfTwoAndChecksKeyUniqueness() public {
        _mockSigner(C, bytes32(uint256(3)));
        OrrivGuard.Action memory action;
        action.kind = OrrivGuard.Kind.ReplaceSigner;
        action.signer = A;
        action.replacement = C;
        action.expectedFingerprint = keccak256(abi.encodePacked(bytes32(uint256(3)), new bytes(2560)));
        bytes32 id = _propose(action, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(!guard.isSigner(A) && guard.isSigner(C) && guard.signerCount() == 2, "replacement changed quorum count");
        require(guard.policyEpoch() == 1, "replacement did not invalidate prior approvals");
    }

    function testGovernanceThresholdChangesNeedOldQuorumAndStayAboveOperationQuorums() public {
        _mockSigner(C, bytes32(uint256(3)));
        address[] memory signers = new address[](3);
        signers[0] = A;
        signers[1] = B;
        signers[2] = C;
        guard = new OrrivGuard("Orriv test", EXECUTOR, signers, 1, 2, 2, 2);
        OrrivGuard.Action memory raise;
        raise.kind = OrrivGuard.Kind.SetThreshold;
        raise.thresholdKind = OrrivGuard.ThresholdKind.Governance;
        raise.threshold = 3;
        bytes32 id = _propose(raise, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(guard.governanceThreshold() == 3, "governance threshold increase failed");
        require(guard.policyEpoch() == 1, "threshold update did not invalidate prior approvals");
        OrrivGuard.Action memory lower;
        lower.kind = OrrivGuard.Kind.SetThreshold;
        lower.thresholdKind = OrrivGuard.ThresholdKind.Governance;
        lower.threshold = 2;
        id = _propose(lower, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        _mockVerify(C, id, bytes32(uint256(3)), true);
        guard.approve(id, C, _signature(3));
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(guard.governanceThreshold() == 2, "old quorum could not approve safe reduction");
        lower.threshold = 1;
        vm.expectRevert();
        _propose(lower, uint64(block.timestamp + 100));
    }

    function testStaleExtraApprovalDoesNotBlockRemainingDistinctQuorum() public {
        _mockSigner(C, bytes32(uint256(3)));
        address[] memory signers = new address[](3);
        signers[0] = A;
        signers[1] = B;
        signers[2] = C;
        guard = new OrrivGuard("Orriv test", EXECUTOR, signers, 2, 2, 2, 2);
        pause = new PauseTarget(address(guard));
        registry = new RegistryTarget(address(guard));
        _registerTargets();
        bytes32 id = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        _mockVerify(A, id, bytes32(uint256(1)), true);
        guard.approve(id, A, _signature(1));
        _mockVerify(B, id, bytes32(uint256(2)), true);
        guard.approve(id, B, _signature(2));
        _mockVerify(C, id, bytes32(uint256(3)), true);
        guard.approve(id, C, _signature(3));
        _mockSigner(A, bytes32(uint256(4)));
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(pause.paused(), "valid remaining quorum was blocked by one stale extra approval");
    }

    function testPolicyChangeInvalidatesApprovalsFromPriorEpoch() public {
        _registerTargets();
        bytes32 oldAction = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        _approvePair(oldAction);
        OrrivGuard.Action memory update;
        update.kind = OrrivGuard.Kind.SetThreshold;
        update.thresholdKind = OrrivGuard.ThresholdKind.Pause;
        update.threshold = 2;
        bytes32 updateId = _propose(update, uint64(block.timestamp + 100));
        _approvePair(updateId);
        vm.prank(EXECUTOR);
        guard.execute(updateId);
        require(guard.policyEpoch() == 3, "threshold change did not increment policy epoch");
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(oldAction);
        require(!pause.paused(), "old epoch action executed");
    }

    function testUnpauseUsesSeparateQuorumAndRegistryMutationUsesTypedTarget() public {
        _registerTargets();
        bytes32 pauseId = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        _approvePair(pauseId);
        vm.prank(EXECUTOR);
        guard.execute(pauseId);
        bytes32 unpauseId = _propose(_pauseAction(false), uint64(block.timestamp + 100));
        _approvePair(unpauseId);
        vm.prank(EXECUTOR);
        guard.execute(unpauseId);
        require(!pause.paused(), "unpause typed action did not apply");

        OrrivGuard.Action memory entry;
        entry.kind = OrrivGuard.Kind.SetEntry;
        entry.target = address(registry);
        entry.account = address(0xE17);
        entry.flag = true;
        bytes32 entryId = _propose(entry, uint64(block.timestamp + 100));
        _approvePair(entryId);
        vm.prank(EXECUTOR);
        guard.execute(entryId);
        require(registry.isEntryEnabled(address(0xE17)), "typed registry action did not apply");
    }

    function testRegistrationRejectsNoCodeAndMiswiredTargets() public {
        vm.expectRevert();
        _propose(_registration(address(0x1234), OrrivGuard.Kind.RegisterPauseTarget), uint64(block.timestamp + 100));

        PauseTarget miswired = new PauseTarget(address(this));
        bytes32 miswiredId = _propose(
            _registration(address(miswired), OrrivGuard.Kind.RegisterPauseTarget), uint64(block.timestamp + 100)
        );
        _approvePair(miswiredId);
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(miswiredId);
        require(!guard.isPauseTarget(address(miswired)), "miswired target registered");
    }

    function testTargetCodeChangeAfterApprovalInvalidatesRegistration() public {
        PauseTarget candidate = new PauseTarget(address(guard));
        OrrivGuard.Action memory action = _registration(address(candidate), OrrivGuard.Kind.RegisterPauseTarget);
        bytes32 id = _propose(action, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.etch(address(candidate), hex"60006000fd");
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(!guard.isPauseTarget(address(candidate)), "changed target code was registered");
    }

    function testTargetFailureRollsBackTerminalProposalState() public {
        RevertingPauseTarget candidate = new RevertingPauseTarget(address(guard));
        _governance(_registration(address(candidate), OrrivGuard.Kind.RegisterPauseTarget));
        bytes32 id = _propose(_pauseActionFor(address(candidate), true), uint64(block.timestamp + 100));
        _approvePair(id);
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(guard.proposalStatus(id) == OrrivGuard.Status.Pending, "failed target call terminalized proposal");
    }

    function testGovernanceCanCancelOtherPendingProposal() public {
        _registerTargets();
        bytes32 victim = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        OrrivGuard.Action memory cancel;
        cancel.kind = OrrivGuard.Kind.Cancel;
        cancel.cancelProposal = victim;
        bytes32 cancelId = _propose(cancel, uint64(block.timestamp + 100));
        _approvePair(cancelId);
        vm.prank(EXECUTOR);
        guard.execute(cancelId);
        require(guard.proposalStatus(victim) == OrrivGuard.Status.Cancelled, "governance cancellation not persisted");
    }

    function testCancelAndExecuteRaceBothOrdersPreserveTerminalOutcome() public {
        _registerTargets();

        // If governance cancellation wins first, the victim action cannot subsequently execute.
        bytes32 cancelledVictim = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        OrrivGuard.Action memory cancel;
        cancel.kind = OrrivGuard.Kind.Cancel;
        cancel.cancelProposal = cancelledVictim;
        bytes32 cancelBeforeExecution = _propose(cancel, uint64(block.timestamp + 100));
        _approvePair(cancelBeforeExecution);
        _approvePair(cancelledVictim);
        vm.prank(EXECUTOR);
        guard.execute(cancelBeforeExecution);
        require(guard.proposalStatus(cancelledVictim) == OrrivGuard.Status.Cancelled, "cancel did not win race");
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(cancelledVictim);
        require(guard.proposalStatus(cancelledVictim) == OrrivGuard.Status.Cancelled, "cancelled victim status changed");
        require(!pause.paused(), "cancelled victim action mutated target");

        // If the victim executes first, a previously approved cancel proposal cannot overwrite it.
        bytes32 executedVictim = _propose(_pauseAction(true), uint64(block.timestamp + 100));
        cancel.cancelProposal = executedVictim;
        bytes32 cancelAfterExecution = _propose(cancel, uint64(block.timestamp + 100));
        _approvePair(executedVictim);
        _approvePair(cancelAfterExecution);
        vm.prank(EXECUTOR);
        guard.execute(executedVictim);
        require(pause.paused(), "victim execution did not apply before cancellation race");
        require(guard.proposalStatus(executedVictim) == OrrivGuard.Status.Executed, "victim not executed");
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(cancelAfterExecution);
        require(guard.proposalStatus(executedVictim) == OrrivGuard.Status.Executed, "cancel rewrote executed victim");
        require(
            guard.proposalStatus(cancelAfterExecution) == OrrivGuard.Status.Pending, "failed cancel was terminalized"
        );
    }

    function testConstructorRejectsMoreThanSixteenSigners() public {
        address[] memory tooMany = new address[](17);
        for (uint256 i; i < tooMany.length; ++i) {
            tooMany[i] = address(uint160(1000 + i));
            _mockSigner(tooMany[i], bytes32(i + 10));
        }
        vm.expectRevert();
        new OrrivGuard("Orriv test", EXECUTOR, tooMany, 1, 2, 2, 2);
    }

    function testTwoOfTwoGovernanceCannotReplaceSignerWithUnusableKey() public {
        _mockSigner(C, bytes32(uint256(3)));
        OrrivGuard.Action memory replacement = _replaceSignerAction(B, C, keccak256(_publicKey(3)));
        bytes32 id = _propose(replacement, uint64(block.timestamp + 100));
        _mockVerify(A, id, bytes32(uint256(1)), true);
        guard.approve(id, A, _signature(1));

        vm.mockCall(
            address(0xa02),
            abi.encodeWithSignature("pqcKeyStatus(address)", B),
            abi.encode(false, uint8(1), _publicKey(2), false)
        );
        vm.expectRevert();
        guard.approve(id, B, _signature(2));
        vm.expectRevert();
        vm.prank(EXECUTOR);
        guard.execute(id);
        require(guard.governanceThreshold() == 2, "unapproved recovery changed governance");
        require(guard.proposalStatus(id) == OrrivGuard.Status.Pending, "failed recovery changed status");
    }

    function testGovernanceCanRemoveSignerAndRejectsRemovalThatBreaksQuorum() public {
        _mockSigner(C, bytes32(uint256(3)));
        address[] memory threeSigners = new address[](3);
        threeSigners[0] = A;
        threeSigners[1] = B;
        threeSigners[2] = C;
        guard = new OrrivGuard("Orriv test", EXECUTOR, threeSigners, 1, 2, 2, 2);

        OrrivGuard.Action memory remove;
        remove.kind = OrrivGuard.Kind.RemoveSigner;
        remove.signer = C;
        bytes32 removalId = _propose(remove, uint64(block.timestamp + 100));
        _approvePair(removalId);
        vm.prank(EXECUTOR);
        guard.execute(removalId);
        require(guard.signerCount() == 2 && !guard.isSigner(C), "governance removal did not update signer set");
        require(guard.policyEpoch() == 1, "signer removal did not advance policy epoch");
        require(
            guard.pauseThreshold() <= guard.signerCount() && guard.unpauseThreshold() <= guard.signerCount()
                && guard.registryThreshold() <= guard.signerCount()
                && guard.governanceThreshold() <= guard.signerCount(),
            "removal left an unreachable threshold"
        );

        guard = new OrrivGuard("Orriv test", EXECUTOR, threeSigners, 2, 3, 2, 3);
        remove.signer = C;
        vm.expectRevert();
        _propose(remove, uint64(block.timestamp + 100));
        require(guard.signerCount() == 3 && guard.isSigner(C), "rejected removal mutated signer set");
    }

    function _registerTargets() private {
        _governance(_registration(address(pause), OrrivGuard.Kind.RegisterPauseTarget));
        _governance(_registration(address(registry), OrrivGuard.Kind.RegisterRegistryTarget));
    }

    function _deployWithName(string memory name) private returns (OrrivGuard deployed) {
        address[] memory signers = new address[](2);
        signers[0] = A;
        signers[1] = B;
        deployed = new OrrivGuard(name, EXECUTOR, signers, 1, 2, 2, 2);
    }

    function _expectInvalidName(string memory name) private {
        vm.expectRevert();
        _deployWithName(name);
    }

    function _expectInvalidNameBytes(bytes memory nameBytes) private {
        _expectInvalidName(string(nameBytes));
    }

    function _thresholdAction(OrrivGuard.ThresholdKind kind, uint8 threshold)
        private
        pure
        returns (OrrivGuard.Action memory action)
    {
        action.kind = OrrivGuard.Kind.SetThreshold;
        action.thresholdKind = kind;
        action.threshold = threshold;
    }

    function _replaceSignerAction(address oldSigner, address replacement, bytes32 fingerprint)
        private
        pure
        returns (OrrivGuard.Action memory action)
    {
        action.kind = OrrivGuard.Kind.ReplaceSigner;
        action.signer = oldSigner;
        action.replacement = replacement;
        action.expectedFingerprint = fingerprint;
    }

    function _requirePrintable(bytes memory value) private pure {
        for (uint256 i; i < value.length; ++i) {
            require(
                (value[i] >= 0x20 && value[i] <= 0x7e) || value[i] == 0x0a,
                "signing message is not printable ASCII text"
            );
        }
    }

    function _governance(OrrivGuard.Action memory action) private {
        bytes32 id = _propose(action, uint64(block.timestamp + 100));
        _approvePair(id);
        vm.prank(EXECUTOR);
        guard.execute(id);
    }

    function _approvePair(bytes32 id) private {
        _mockVerify(A, id, bytes32(uint256(1)), true);
        guard.approve(id, A, _signature(1));
        _mockVerify(B, id, bytes32(uint256(2)), true);
        guard.approve(id, B, _signature(2));
    }

    function _propose(OrrivGuard.Action memory action, uint64 expiry) private returns (bytes32 id) {
        vm.prank(EXECUTOR);
        id = guard.propose(action, expiry);
    }

    function _pauseAction(bool value) private view returns (OrrivGuard.Action memory a) {
        return _pauseActionFor(address(pause), value);
    }

    function _pauseActionFor(address target, bool value) private pure returns (OrrivGuard.Action memory a) {
        a.kind = value ? OrrivGuard.Kind.Pause : OrrivGuard.Kind.Unpause;
        a.target = target;
        a.flag = false;
    }

    function _registration(address target, OrrivGuard.Kind kind) private view returns (OrrivGuard.Action memory a) {
        a.kind = kind;
        a.target = target;
        a.expectedTargetCodeHash = target.codehash;
    }

    function _mockSigner(address signer, bytes32 fingerprint) private {
        bytes memory key = _publicKey(uint256(fingerprint));
        vm.mockCall(
            address(0xa02),
            abi.encodeWithSignature("pqcKeyStatus(address)", signer),
            abi.encode(true, uint8(1), key, true)
        );
    }

    function _publicKey(uint256 fingerprint) private pure returns (bytes memory) {
        return abi.encodePacked(bytes32(fingerprint), new bytes(2560));
    }

    function _mockVerify(address signer, bytes32 id, bytes32 fingerprint, bool valid) private {
        _mockVerifier(
            _publicKey(uint256(fingerprint)),
            _signature(signer == A ? 1 : signer == B ? 2 : 3),
            guard.approvalMessage(id, signer),
            abi.encode(valid)
        );
    }

    function _mockVerifier(bytes memory key, bytes memory signature, bytes memory message, bytes memory response)
        private
    {
        vm.mockCall(
            address(0xa01), abi.encodeWithSignature("pqcVerify(bytes,bytes,bytes)", key, signature, message), response
        );
    }

    function _replaceBytes(bytes memory input, bytes memory before_, bytes memory after_)
        private
        pure
        returns (bytes memory output)
    {
        require(before_.length != 0, "empty search string");
        uint256 start = type(uint256).max;
        if (input.length >= before_.length) {
            for (uint256 i; i <= input.length - before_.length; ++i) {
                bool match_ = true;
                for (uint256 j; j < before_.length; ++j) {
                    if (input[i + j] != before_[j]) {
                        match_ = false;
                        break;
                    }
                }
                if (match_) {
                    start = i;
                    break;
                }
            }
        }
        require(start != type(uint256).max, "search string missing");
        output = new bytes(input.length - before_.length + after_.length);
        for (uint256 i; i < start; ++i) {
            output[i] = input[i];
        }
        for (uint256 i; i < after_.length; ++i) {
            output[start + i] = after_[i];
        }
        for (uint256 i = start + before_.length; i < input.length; ++i) {
            output[start + after_.length + i - start - before_.length] = input[i];
        }
    }

    function _signature(uint8 fill) private pure returns (bytes memory signature) {
        signature = new bytes(4627);
        for (uint256 i; i < signature.length; ++i) {
            signature[i] = bytes1(fill);
        }
    }

    function _contains(bytes memory haystack, bytes memory needle) private pure returns (bool) {
        if (needle.length == 0 || haystack.length < needle.length) return false;
        for (uint256 i; i <= haystack.length - needle.length; ++i) {
            bool same = true;
            for (uint256 j; j < needle.length; ++j) {
                if (haystack[i + j] != needle[j]) {
                    same = false;
                    break;
                }
            }
            if (same) return true;
        }
        return false;
    }
}
