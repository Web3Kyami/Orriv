// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal registry target whose entries are controlled only by its Orriv guard.
contract RegistryTarget {
    error InvalidGuard();
    error InvalidEntry();
    error OnlyGuard();

    address public immutable guard;
    mapping(address entry => bool enabled) public isEntryEnabled;

    event EntryStateChanged(address indexed entry, bool enabled);

    constructor(address guard_) {
        if (guard_ == address(0)) revert InvalidGuard();
        guard = guard_;
    }

    function setEntry(address entry, bool enabled) external {
        if (msg.sender != guard) revert OnlyGuard();
        if (entry == address(0)) revert InvalidEntry();
        isEntryEnabled[entry] = enabled;
        emit EntryStateChanged(entry, enabled);
    }
}
