// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal application target whose pause state is controlled only by its Orriv guard.
contract PauseTarget {
    error InvalidGuard();
    error OnlyGuard();

    address public immutable guard;
    bool public paused;

    event PauseStateChanged(bool paused);

    constructor(address guard_) {
        if (guard_ == address(0)) revert InvalidGuard();
        guard = guard_;
    }

    function setPaused(bool paused_) external {
        if (msg.sender != guard) revert OnlyGuard();
        paused = paused_;
        emit PauseStateChanged(paused_);
    }
}
