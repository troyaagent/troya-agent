// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TroyaRulesVault, TroyaRulesFactory} from "../src/TroyaRulesVault.sol";
import {MockToken} from "./TroyaIndexMocks.sol";

contract MockFeed {
    int256 public answer; uint256 public updatedAt; uint8 public immutable decimals;
    constructor(int256 a, uint8 d) { answer = a; decimals = d; updatedAt = block.timestamp; }
    function set(int256 a) external { answer = a; updatedAt = block.timestamp; }
    function setAt(uint256 t) external { updatedAt = t; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) { return (1, answer, updatedAt, updatedAt, 1); }
}

/// Swaps ETH <-> a token at a set USD price, with a fill factor (10_000 = fair) and an optional thief mode
contract MockRouter {
    MockToken public token; uint256 public ethUsd; uint256 public tokenUsd; uint256 public fillBps = 10_000; address public thief;
    constructor(MockToken t) { token = t; }
    receive() external payable {}
    function setPrices(uint256 e, uint256 t) external { ethUsd = e; tokenUsd = t; }
    function setFill(uint256 b) external { fillBps = b; }
    function setThief(address a) external { thief = a; }
    function buy() external payable {   // ETH in, token out (18 decimals both)
        uint256 out = msg.value * ethUsd / tokenUsd * fillBps / 10_000;
        token.mint(thief == address(0) ? msg.sender : thief, out);
    }
    function sell(uint256 amount) external {   // token in, ETH out
        IERC20(address(token)).transferFrom(msg.sender, address(this), amount);
        uint256 out = amount * tokenUsd / ethUsd * fillBps / 10_000;
        (bool ok,) = (thief == address(0) ? msg.sender : thief).call{value: out}("");
        require(ok);
    }
    function pullMore(uint256 amount) external { IERC20(address(token)).transferFrom(msg.sender, address(this), amount); }
}

contract TroyaRulesVaultTest is Test {
    address owner = address(0xA11CE);
    address agent = address(0xA9E7);
    MockToken nvda;
    MockFeed ethFeed;
    MockFeed nvdaFeed;
    MockRouter router;
    TroyaRulesVault v;

    function setUp() public {
        vm.warp(1_800_000_000);
        nvda = new MockToken("NVDA", 18);
        ethFeed = new MockFeed(2000e8, 8);      // ETH $2,000
        nvdaFeed = new MockFeed(150e8, 8);      // NVDA $150
        router = new MockRouter(nvda);
        router.setPrices(2000, 150);
        vm.deal(address(router), 100 ether);
        address[] memory routers = new address[](1); routers[0] = address(router);
        address[] memory a = new address[](2); a[0] = address(0); a[1] = address(nvda);
        address[] memory f = new address[](2); f[0] = address(ethFeed); f[1] = address(nvdaFeed);
        uint32[] memory ages = new uint32[](2); ages[0] = 3600; ages[1] = 3600;
        TroyaRulesFactory fac = new TroyaRulesFactory();
        vm.prank(owner);
        v = TroyaRulesVault(payable(fac.create(agent, routers, a, f, ages, 1500e18, 2000, 100)));   // principal $1,500, breaker 20%, guard 1%
        vm.deal(address(v), 1 ether);   // $2,000
    }

    function _buy(uint256 eth) internal returns (uint256) {
        vm.prank(agent);
        return v.trade(address(router), address(0), address(nvda), eth, abi.encodeCall(MockRouter.buy, ()));
    }

    function test_factoryOwnerIsCaller() public view {
        assertEq(v.owner(), owner);
        assertEq(v.agent(), agent);
        assertEq(v.navUsd(), 2000e18);
    }

    function test_fairTradeGoesThrough() public {
        uint256 got = _buy(0.3 ether);
        assertEq(got, 0.3 ether * 2000 / 150);
        assertEq(IERC20(address(nvda)).allowance(address(v), address(router)), 0);
        assertApproxEqAbs(v.navUsd(), 2000e18, 1e9);
        // and back
        vm.prank(agent);
        v.trade(address(router), address(nvda), address(0), got, abi.encodeCall(MockRouter.sell, (got)));
        assertApproxEqAbs(address(v).balance, 1 ether, 1e9);
        assertEq(IERC20(address(nvda)).allowance(address(v), address(router)), 0, "approval reset after a token sale");
    }

    function test_priceGuardRevertsABadFill() public {
        router.setFill(9_700);   // 3% worse than Chainlink, the guard allows 1%
        vm.prank(agent);
        vm.expectRevert();
        v.trade(address(router), address(0), address(nvda), 0.3 ether, abi.encodeCall(MockRouter.buy, ()));
        router.setFill(9_950);   // 0.5% worse: inside the guard
        _buy(0.3 ether);
    }

    function test_principalCannotBeTouched() public {
        vm.prank(owner);
        v.setRules(1995e18, 2000, 100);   // principal $1,995 of $2,000
        router.setFill(9_900);            // a 1% worse fill is inside the guard but takes $6 of value
        vm.prank(agent);
        vm.expectRevert();
        v.trade(address(router), address(0), address(nvda), 0.3 ether, abi.encodeCall(MockRouter.buy, ()));
    }

    function test_lossBreakerFreezes() public {
        _buy(0.5 ether);                   // high-water mark set at $2,000
        nvdaFeed.set(30e8);                // NVDA falls 80%: the vault is far below 80% of its mark
        ethFeed.set(2000e8);
        uint256 got = _buy(0.01 ether);
        assertEq(got, 0, "nothing traded");
        assertTrue(v.frozen());
        vm.prank(agent);
        vm.expectRevert(TroyaRulesVault.IsFrozen.selector);
        v.trade(address(router), address(0), address(nvda), 0.01 ether, abi.encodeCall(MockRouter.buy, ()));
        vm.prank(owner);
        v.unfreeze();
        assertFalse(v.frozen());
        assertEq(v.highWaterUsd(), v.navUsd(), "unfreeze resets the mark to today's value");
    }

    function test_thiefRouterGetsNothingThrough() public {
        router.setThief(address(0xBAD));
        vm.prank(agent);
        vm.expectRevert();
        v.trade(address(router), address(0), address(nvda), 0.3 ether, abi.encodeCall(MockRouter.buy, ()));
        assertEq(address(v).balance, 1 ether);
    }

    function test_routerCannotPullMoreThanApproved() public {
        _buy(0.3 ether);
        uint256 bal = IERC20(address(nvda)).balanceOf(address(v));
        vm.prank(agent);
        vm.expectRevert();
        v.trade(address(router), address(nvda), address(0), 1, abi.encodeCall(MockRouter.pullMore, (bal)));
    }

    function test_onlyAgentTradesOnlyOwnerWithdraws() public {
        vm.expectRevert(TroyaRulesVault.NotAgent.selector);
        v.trade(address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(MockRouter.buy, ()));
        vm.prank(agent);
        vm.expectRevert(TroyaRulesVault.NotOwner.selector);
        v.withdraw(address(0), 1 ether, agent);
        vm.prank(owner);
        v.withdraw(address(0), 0.4 ether, owner);
        assertEq(owner.balance, 0.4 ether);
    }

    function test_withdrawLowersTheMarkSoItNeverTrips() public {
        _buy(0.1 ether);
        uint256 hw = v.highWaterUsd();
        vm.prank(owner);
        v.withdraw(address(0), 0.5 ether, owner);
        assertEq(v.highWaterUsd(), hw - 1000e18);
        vm.prank(owner);
        v.setRules(0, 2000, 100);
        _buy(0.01 ether);
        assertFalse(v.frozen());
    }

    function test_unlistedRouterAndAssetRefused() public {
        MockToken other = new MockToken("X", 18);
        vm.prank(agent);
        vm.expectRevert(TroyaRulesVault.RouterNotAllowed.selector);
        v.trade(address(0xDEAD), address(0), address(nvda), 0.1 ether, "");
        vm.prank(agent);
        vm.expectRevert(TroyaRulesVault.AssetNotListed.selector);
        v.trade(address(router), address(0), address(other), 0.1 ether, "");
    }

    function test_stalePriceStopsTradesButNotTheOwner() public {
        _buy(0.1 ether);
        vm.warp(block.timestamp + 7200);
        vm.prank(agent);
        vm.expectRevert();
        v.trade(address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(MockRouter.buy, ()));
        vm.startPrank(owner);
        v.freeze();
        v.withdraw(address(nvda), IERC20(address(nvda)).balanceOf(address(v)), owner);
        v.withdraw(address(0), address(v).balance, owner);
        vm.stopPrank();
        assertEq(address(v).balance, 0);
    }

    function test_badRulesRefused() public {
        vm.startPrank(owner);
        vm.expectRevert(TroyaRulesVault.BadRules.selector);
        v.setRules(0, 0, 100);
        vm.expectRevert(TroyaRulesVault.BadRules.selector);
        v.setRules(0, 2000, 2500);
        vm.stopPrank();
    }

    function testFuzz_guardHoldsForAnyFill(uint16 fill) public {
        fill = uint16(bound(fill, 5_000, 10_000));
        router.setFill(fill);
        vm.prank(agent);
        if (fill < 9_900) {
            vm.expectRevert();
            v.trade(address(router), address(0), address(nvda), 0.2 ether, abi.encodeCall(MockRouter.buy, ()));
        } else {
            uint256 got = v.trade(address(router), address(0), address(nvda), 0.2 ether, abi.encodeCall(MockRouter.buy, ()));
            // within integer rounding of the 99% line (the mock router floors its own math)
            assertGe(got * 10_000 + 1e9, (0.2 ether * 2000 / 150) * 9_900);
        }
    }
}
