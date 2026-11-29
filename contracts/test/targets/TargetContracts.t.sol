// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PauseTarget} from "../../src/targets/PauseTarget.sol";
import {RegistryTarget} from "../../src/targets/RegistryTarget.sol";

contract UntrustedTargetCaller {
    function setPaused(PauseTarget target, bool paused) external {
        target.setPaused(paused);
    }

    function setEntry(RegistryTarget target, address entry, bool enabled) external {
        target.setEntry(entry, enabled);
    }
}

contract TargetContractsTest {
    PauseTarget private pauseTarget;
    RegistryTarget private registryTarget;
    UntrustedTargetCaller private untrusted;

    address private constant ENTRY = address(0xE17);

    function setUp() public {
        pauseTarget = new PauseTarget(address(this));
        registryTarget = new RegistryTarget(address(this));
        untrusted = new UntrustedTargetCaller();
    }

    function testGuardCanPauseAndUnpause() public {
        pauseTarget.setPaused(true);
        require(pauseTarget.paused(), "guard could not pause");

        pauseTarget.setPaused(false);
        require(!pauseTarget.paused(), "guard could not unpause");
    }

    function testDirectPauseAccessIsDeniedWithoutChangingState() public {
        pauseTarget.setPaused(true);
        (bool ok,) = address(untrusted).call(abi.encodeCall(UntrustedTargetCaller.setPaused, (pauseTarget, false)));
        require(!ok, "unguarded pause succeeded");
        require(pauseTarget.paused(), "denied unpause changed state");
    }

    function testGuardCanEnableAndDisableRegistryEntry() public {
        registryTarget.setEntry(ENTRY, true);
        require(registryTarget.isEntryEnabled(ENTRY), "guard could not enable entry");

        registryTarget.setEntry(ENTRY, false);
        require(!registryTarget.isEntryEnabled(ENTRY), "guard could not disable entry");
    }

    function testDirectRegistryAccessIsDeniedWithoutChangingState() public {
        registryTarget.setEntry(ENTRY, true);
        (bool ok,) =
            address(untrusted).call(abi.encodeCall(UntrustedTargetCaller.setEntry, (registryTarget, ENTRY, false)));
        require(!ok, "unguarded registry update succeeded");
        require(registryTarget.isEntryEnabled(ENTRY), "denied update changed registry");
    }

    function testGuardAddressIsImmutableAcrossStateChanges() public {
        require(pauseTarget.guard() == address(this), "pause guard not wired");
        require(registryTarget.guard() == address(this), "registry guard not wired");

        pauseTarget.setPaused(true);
        registryTarget.setEntry(ENTRY, true);

        require(pauseTarget.guard() == address(this), "pause guard changed");
        require(registryTarget.guard() == address(this), "registry guard changed");
    }

    function testZeroAddressRegistryEntryIsRejected() public {
        (bool ok,) = address(registryTarget).call(abi.encodeCall(RegistryTarget.setEntry, (address(0), true)));
        require(!ok, "zero address registry entry accepted");
        require(!registryTarget.isEntryEnabled(address(0)), "zero entry state changed");
    }

    function testZeroGuardIsRejected() public {
        bool pauseRejected;
        try new PauseTarget(address(0)) returns (PauseTarget) {}
        catch {
            pauseRejected = true;
        }
        bool registryRejected;
        try new RegistryTarget(address(0)) returns (RegistryTarget) {}
        catch {
            registryRejected = true;
        }
        require(pauseRejected, "zero pause guard accepted");
        require(registryRejected, "zero registry guard accepted");
    }
}
