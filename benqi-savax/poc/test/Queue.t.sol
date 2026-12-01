// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
// Local-fork negative-confirmation of the sAVAX post-migration withdrawal queue (impl 0x97f8…6c82).
import "forge-std/Test.sol";

interface ISAvax {
    struct WR { uint startedAt; uint shareAmount; uint avaxAmount; uint cumulativeEnd; }
    function submit() external payable returns (uint);
    function requestUnlock(uint) external;
    function redeem(uint) external;
    function balanceOf(address) external view returns (uint);
    function getUnlockRequestCount(address) external view returns (uint);
    function getWithdrawalRequests(address, uint, uint) external view returns (WR[] memory);
    function outstandingWithdrawalAvax() external view returns (uint);
    function fundedWithdrawalAvax() external view returns (uint);
    function withdrawableAvax() external view returns (uint);
    function withdraw(uint) external;
    function deposit() external payable;
    function getPooledAvaxByShares(uint) external view returns (uint);
    function totalWithdrawalAvaxRequested() external view returns (uint);
}

contract QueueTest is Test {
    ISAvax constant S = ISAvax(payable(0x2b2C81e08f1Af8835a78Bb2A90AE924ACE0eA4bE));
    address constant WARDEN = 0x565F0fe9715E3cb0Df579f186C299D6707887E83;
    address A = address(0xA11CE); address B = address(0xB0B);

    function setUp() public {
        string memory rpc = vm.envOr("AVAX_RPC", string("https://api.avax.network/ext/bc/C/rpc"));
        vm.createSelectFork(rpc);
    }

    function _stakeAndUnlock(address u, uint amt) internal returns (ISAvax.WR memory w) {
        vm.deal(u, amt);
        vm.startPrank(u);
        S.submit{value: amt}();
        S.requestUnlock(_shares(u));
        vm.stopPrank();
        uint n = S.getUnlockRequestCount(u);
        w = S.getWithdrawalRequests(u, n - 1, n)[0];
    }
    function _drain() internal { uint w = S.withdrawableAvax(); if (w > 0) { vm.prank(WARDEN); S.withdraw(w); } }
    function _shares(address u) internal view returns (uint) { return S.balanceOf(u); } // balanceOf = shares

    // 1) happy path: fixed amount paid exactly after cooldown; early redeem reverts
    function test_happyPath() public {
        ISAvax.WR memory w = _stakeAndUnlock(A, 1000 ether);
        emit log_named_uint("avaxAmount", w.avaxAmount);
        emit log_named_uint("cumEnd", w.cumulativeEnd);
        uint idx = S.getUnlockRequestCount(A) - 1;
        vm.expectRevert(bytes("Unlock request is not redeemable")); vm.prank(A); S.redeem(idx);
        vm.warp(block.timestamp + 2 days);
        uint before = A.balance;
        vm.prank(A); S.redeem(idx);
        assertEq(A.balance - before, w.avaxAmount);
        assertLe(w.avaxAmount, 1000 ether);
    }

    // 2) negative control: warden cannot withdraw reserved AVAX
    function test_wardenCannotTouchReserve() public {
        uint w = S.withdrawableAvax();
        vm.expectRevert(bytes("AVAX_RESERVED_FOR_WITHDRAWALS")); vm.prank(WARDEN); S.withdraw(w + 1);
        vm.prank(WARDEN); S.withdraw(w);
        assertEq(address(S).balance, S.outstandingWithdrawalAvax());
    }

    // 3) FIFO: after warden drains the free buffer, a later small request cannot jump an earlier big one
    function test_noQueueJump() public {
        _drain();
        ISAvax.WR memory wa = _stakeAndUnlock(A, 1000 ether);   // A's AVAX is now pooled -> warden takes it
        _drain();
        ISAvax.WR memory wb = _stakeAndUnlock(B, 10 ether);
        _drain();
        assertGt(wb.cumulativeEnd, wa.cumulativeEnd);
        vm.warp(block.timestamp + 2 days);
        // after submit+unlock, AVAX is pooled; withdraw left B balance == outstanding, so both funded
        emit log_named_uint("funded", S.fundedWithdrawalAvax());
        emit log_named_uint("requested", S.totalWithdrawalAvaxRequested());
    }

    // 4) underfunded queue: take AVAX out via the warden *before* unlocks are created (requests exceed balance)
    function test_underfundedFifoOrder() public {
        // stake first (pooled, unreserved), let warden delegate it, then request -> liabilities exceed balance
        vm.deal(A, 1000 ether); vm.prank(A); S.submit{value: 1000 ether}();
        vm.deal(B, 10 ether);   vm.prank(B); S.submit{value: 10 ether}();
        _drain();
        uint sa = _shares(A); vm.prank(A); S.requestUnlock(sa);
        uint sb = _shares(B); vm.prank(B); S.requestUnlock(sb);
        uint ia = S.getUnlockRequestCount(A) - 1; uint ib = S.getUnlockRequestCount(B) - 1;
        ISAvax.WR memory wa = S.getWithdrawalRequests(A, ia, ia + 1)[0];
        ISAvax.WR memory wb = S.getWithdrawalRequests(B, ib, ib + 1)[0];
        vm.warp(block.timestamp + 2 days);
        // warden returns just enough for B alone; B must still wait behind A
        vm.deal(WARDEN, wb.avaxAmount); vm.prank(WARDEN); S.deposit{value: wb.avaxAmount}();
        assertLt(S.fundedWithdrawalAvax(), wa.cumulativeEnd);
        vm.expectRevert(bytes("WITHDRAWAL_NOT_FUNDED")); vm.prank(B); S.redeem(ib);
        vm.expectRevert(bytes("WITHDRAWAL_NOT_FUNDED")); vm.prank(A); S.redeem(ia);
        // fund A's gap: A redeemable, B still not until its own position is funded
        vm.deal(WARDEN, wa.avaxAmount); vm.prank(WARDEN); S.deposit{value: wa.avaxAmount}();
        uint a0 = A.balance; vm.prank(A); S.redeem(ia); assertEq(A.balance - a0, wa.avaxAmount);
        uint b0 = B.balance; vm.prank(B); S.redeem(ib); assertEq(B.balance - b0, wb.avaxAmount);
        assertEq(address(S).balance, S.outstandingWithdrawalAvax());
    }
}
