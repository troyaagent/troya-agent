// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TroyaXenia, TroyaXeniaSetup} from "../src/TroyaXenia.sol";
import {MockToken} from "./TroyaIndexMocks.sol";
import {MockFeed} from "./TroyaRulesVault.t.sol";

/// The part of a Safe v1.4.1 a module touches: enabled modules run calls as the Safe, owners are listed.
contract MiniSafe {
    mapping(address => bool) public modules;
    mapping(address => bool) public owners;
    constructor(address owner) { owners[owner] = true; }
    receive() external payable {}
    function isOwner(address a) external view returns (bool) { return owners[a]; }
    function enableModule(address m) external { require(msg.sender == address(this), "GS031"); modules[m] = true; }
    function execTransactionFromModuleReturnData(address to, uint256 value, bytes calldata data, uint8 op)
        external returns (bool ok, bytes memory ret)
    {
        require(modules[msg.sender], "GS104");
        require(op == 0, "call only");
        (ok, ret) = to.call{value: value}(data);
    }
    /// the owner acting through the Safe (stands in for execTransaction with the owner's signature)
    function run(address to, uint256 value, bytes calldata data) external returns (bytes memory) {
        require(owners[msg.sender], "GS026");
        (bool ok, bytes memory ret) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
        return ret;
    }
    function delegate(address to, bytes calldata data) external {
        require(owners[msg.sender], "GS026");
        (bool ok, bytes memory ret) = to.delegatecall(data);
        if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
    }
}

/// ETH <-> token at set prices; a fill factor; a thief mode; and greed: pull a second token the Safe once approved
contract XRouter {
    MockToken public token; MockToken public other;
    uint256 public ethUsd; uint256 public tokenUsd; uint256 public fillBps = 10_000; address public thief;
    constructor(MockToken t, MockToken o) { token = t; other = o; }
    receive() external payable {}
    function setPrices(uint256 e, uint256 t) external { ethUsd = e; tokenUsd = t; }
    function setFill(uint256 b) external { fillBps = b; }
    function setThief(address a) external { thief = a; }
    function buy() external payable {
        token.mint(thief == address(0) ? msg.sender : thief, msg.value * ethUsd / tokenUsd * fillBps / 10_000);
    }
    function sell(uint256 amount) external {
        IERC20(address(token)).transferFrom(msg.sender, address(this), amount);
        (bool ok,) = (thief == address(0) ? msg.sender : thief).call{value: amount * tokenUsd / ethUsd * fillBps / 10_000}("");
        require(ok);
    }
    function pullMore(uint256 amount) external { IERC20(address(token)).transferFrom(msg.sender, address(this), amount); }
    function sellAndTakeOther(uint256 amount, uint256 o) external {
        this.sellFor(msg.sender, amount);
        IERC20(address(other)).transferFrom(msg.sender, address(this), o);
    }
    function sellFor(address from, uint256 amount) external {
        require(msg.sender == address(this));
        IERC20(address(token)).transferFrom(from, address(this), amount);
        (bool ok,) = from.call{value: amount * tokenUsd / ethUsd}("");
        require(ok);
    }
}

contract TroyaXeniaTest is Test {
    address owner = address(0xA11CE);
    address cosigner = address(0xC051);
    address agent = address(0xA9E7);
    MockToken nvda; MockToken usdg;
    MockFeed ethFeed; MockFeed nvdaFeed; MockFeed usdgFeed;
    XRouter router;
    TroyaXenia x;
    MiniSafe safe;
    uint64 until;

    function setUp() public {
        vm.warp(1_800_000_000);
        nvda = new MockToken("NVDA", 18);
        usdg = new MockToken("USDG", 6);
        ethFeed = new MockFeed(2000e8, 8);
        nvdaFeed = new MockFeed(150e8, 8);
        usdgFeed = new MockFeed(1e8, 8);
        router = new XRouter(nvda, usdg);
        router.setPrices(2000, 150);
        vm.deal(address(router), 100 ether);
        x = new TroyaXenia();
        safe = new MiniSafe(owner);
        vm.deal(address(safe), 1 ether);                   // $2,000
        usdg.mint(address(safe), 500e6);                   // $500
        until = uint64(block.timestamp + 30 days);

        // made the way the page makes it: setup() delegatecalls TroyaXeniaSetup.enable as the Safe
        TroyaXeniaSetup helper = new TroyaXeniaSetup();
        address[] memory a = new address[](3); a[0] = address(0); a[1] = address(nvda); a[2] = address(usdg);
        address[] memory f = new address[](3); f[0] = address(ethFeed); f[1] = address(nvdaFeed); f[2] = address(usdgFeed);
        uint32[] memory ages = new uint32[](3); ages[0] = 3600; ages[1] = 3600; ages[2] = 86400;
        address[] memory r = new address[](1); r[0] = address(router);
        vm.prank(owner);
        safe.delegate(address(helper), abi.encodeCall(TroyaXeniaSetup.enable,
            (address(x), TroyaXenia.Rules(100, a, f, ages, r, agent, 1000e18, 3000e18, until))));   // $1,000 a day, $3,000 in all, 1% guard
    }

    function _buy(uint256 eth) internal returns (uint256 spent, uint256 got) {
        vm.prank(agent);
        return x.trade(address(safe), address(router), address(0), address(nvda), eth, abi.encodeCall(XRouter.buy, ()));
    }

    function _asSafe(bytes memory data) internal {
        vm.prank(owner);
        safe.run(address(x), 0, data);
    }

    function test_setupEnablesAndWritesTheRules() public view {
        assertTrue(safe.modules(address(x)));
        (bool stopped, uint16 slip, bool configured) = x.accounts(address(safe));
        assertFalse(stopped); assertEq(slip, 100); assertTrue(configured);
        assertEq(x.assetCount(address(safe)), 3);
        assertTrue(x.routers(address(safe), address(router)));
        (uint256 today, uint256 total) = x.allowance(address(safe), agent);
        assertEq(today, 1000e18); assertEq(total, 3000e18);
    }

    function test_setupHelperRefusesADirectCall() public {
        TroyaXeniaSetup helper = new TroyaXeniaSetup();
        address[] memory none = new address[](0); uint32[] memory n32 = new uint32[](0);
        vm.expectRevert(bytes("delegatecall only"));
        helper.enable(address(x), TroyaXenia.Rules(100, none, none, n32, none, address(0), 0, 0, 0));
    }

    function test_fairBuyStaysInTheSafe() public {
        (uint256 spent, uint256 got) = _buy(0.3 ether);   // $600
        assertEq(spent, 0.3 ether);
        assertEq(got, 0.3 ether * 2000 / 150);
        assertEq(nvda.balanceOf(address(safe)), got);
        assertEq(nvda.balanceOf(agent), 0);
        (uint256 today, uint256 total) = x.allowance(address(safe), agent);
        assertEq(today, 400e18); assertEq(total, 2400e18);
    }

    function test_sellResetsTheApproval() public {
        _buy(0.2 ether);   // a sale counts against the day too: $400 in, $400 out
        uint256 bal = nvda.balanceOf(address(safe));
        vm.prank(agent);
        (uint256 spent,) = x.trade(address(safe), address(router), address(nvda), address(0), bal, abi.encodeCall(XRouter.sell, (bal)));
        assertEq(spent, bal);
        assertEq(nvda.allowance(address(safe), address(router)), 0);
        assertApproxEqAbs(address(safe).balance, 1 ether, 1e6);
    }

    function test_dailyCapThenNextDay() public {
        _buy(0.4 ether);                                    // $800
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(TroyaXenia.OverDaily.selector, 1200e18, 1000e18));
        x.trade(address(safe), address(router), address(0), address(nvda), 0.2 ether, abi.encodeCall(XRouter.buy, ()));
        vm.warp(block.timestamp + 1 days);
        ethFeed.set(2000e8); nvdaFeed.set(150e8); usdgFeed.set(1e8);
        _buy(0.2 ether);                                    // a new UTC day
        (uint256 today,) = x.allowance(address(safe), agent);
        assertEq(today, 600e18);
    }

    function test_totalBudget() public {
        vm.deal(address(safe), 10 ether);
        for (uint256 i; i < 3; i++) {
            _buy(0.5 ether);                                // $1,000 each day
            vm.warp(block.timestamp + 1 days);
            ethFeed.set(2000e8); nvdaFeed.set(150e8); usdgFeed.set(1e8);
        }
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(TroyaXenia.OverBudget.selector, 3000e18 + 2e18, 3000e18));
        x.trade(address(safe), address(router), address(0), address(nvda), 0.001 ether, abi.encodeCall(XRouter.buy, ()));
    }

    function test_expiry() public {
        vm.warp(until + 1);
        ethFeed.set(2000e8); nvdaFeed.set(150e8);
        vm.prank(agent);
        vm.expectRevert(TroyaXenia.Expired.selector);
        x.trade(address(safe), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
    }

    function test_priceGuard() public {
        router.setFill(9_850);                              // 1.5% short, the guard is 1%
        vm.prank(agent);
        vm.expectRevert();
        x.trade(address(safe), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
        router.setFill(9_950);
        _buy(0.1 ether);
    }

    function test_thiefRouterFails() public {
        router.setThief(address(0xBAD));
        vm.prank(agent);
        vm.expectRevert();
        x.trade(address(safe), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
        assertEq(address(safe).balance, 1 ether);
    }

    function test_routerCannotPullMore() public {
        _buy(0.3 ether);
        vm.prank(agent);
        vm.expectRevert(TroyaXenia.SwapFailed.selector);
        x.trade(address(safe), address(router), address(nvda), address(0), 1e18, abi.encodeCall(XRouter.pullMore, (2e18)));
    }

    function test_otherListedCoinCannotLeave() public {
        _buy(0.2 ether);
        // the owner once approved the router for USDG from the Safe; a crafted route tries to take it on the side
        vm.prank(owner);
        safe.run(address(usdg), 0, abi.encodeCall(IERC20.approve, (address(router), type(uint256).max)));
        uint256 bal = nvda.balanceOf(address(safe));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(TroyaXenia.OtherAssetMoved.selector, address(usdg)));
        x.trade(address(safe), address(router), address(nvda), address(0), bal, abi.encodeCall(XRouter.sellAndTakeOther, (bal, 100e6)));
        assertEq(usdg.balanceOf(address(safe)), 500e6);
    }

    function test_onlyTheGrantedAgent() public {
        vm.prank(address(0xBEEF));
        vm.expectRevert(TroyaXenia.NotAgent.selector);
        x.trade(address(safe), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
    }

    function test_unlistedCoinAndRouterRefused() public {
        MockToken junk = new MockToken("JUNK", 18);
        vm.prank(agent);
        vm.expectRevert(TroyaXenia.AssetNotListed.selector);
        x.trade(address(safe), address(router), address(0), address(junk), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
        vm.prank(agent);
        vm.expectRevert(TroyaXenia.RouterNotAllowed.selector);
        x.trade(address(safe), address(0xD00D), address(0), address(nvda), 0.1 ether, "");
    }

    function test_aRouterCanNeverBeACoinOrTheSafe() public {
        vm.prank(owner);
        vm.expectRevert(TroyaXenia.BadConfig.selector);
        safe.run(address(x), 0, abi.encodeCall(TroyaXenia.setRouter, (address(usdg), true)));
        vm.prank(owner);
        vm.expectRevert(TroyaXenia.BadConfig.selector);
        safe.run(address(x), 0, abi.encodeCall(TroyaXenia.setRouter, (address(safe), true)));
        vm.prank(owner);
        vm.expectRevert(TroyaXenia.BadConfig.selector);
        safe.run(address(x), 0, abi.encodeCall(TroyaXenia.setAsset, (address(router), address(ethFeed), 3600, true)));
    }

    function test_oneOwnerStopsAloneOnlyTheSafeResumes() public {
        vm.prank(address(0xBEEF));
        vm.expectRevert(TroyaXenia.NotOwner.selector);
        x.stop(address(safe));
        vm.prank(owner);
        x.stop(address(safe));                              // one signature, no threshold
        vm.prank(agent);
        vm.expectRevert(TroyaXenia.IsStopped.selector);
        x.trade(address(safe), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
        (uint256 today,) = x.allowance(address(safe), agent);
        assertEq(today, 0);
        vm.prank(owner);
        x.resume();                                         // the owner's own address is not the Safe: nothing changes
        (bool stopped,,) = x.accounts(address(safe));
        assertTrue(stopped);
        _asSafe(abi.encodeCall(TroyaXenia.resume, ()));
        _buy(0.1 ether);
    }

    function test_stopWorksWithAStaleFeed() public {
        vm.warp(block.timestamp + 2 days);
        vm.prank(owner);
        x.stop(address(safe));
        (bool stopped,,) = x.accounts(address(safe));
        assertTrue(stopped);
    }

    function test_takingTheAgentBack() public {
        _asSafe(abi.encodeCall(TroyaXenia.setAgent, (agent, 0, 0, 0)));
        vm.prank(agent);
        vm.expectRevert(TroyaXenia.NotAgent.selector);
        x.trade(address(safe), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
    }

    function test_badConfigRefused() public {
        vm.prank(owner);
        vm.expectRevert(TroyaXenia.BadConfig.selector);
        safe.run(address(x), 0, abi.encodeCall(TroyaXenia.setSlippage, (1_001)));
        vm.prank(owner);
        vm.expectRevert(TroyaXenia.BadConfig.selector);   // total under daily
        safe.run(address(x), 0, abi.encodeCall(TroyaXenia.setAgent, (agent, 100e18, 50e18, until)));
        vm.prank(owner);
        vm.expectRevert(TroyaXenia.BadConfig.selector);   // already over
        safe.run(address(x), 0, abi.encodeCall(TroyaXenia.setAgent, (agent, 100e18, 500e18, uint64(block.timestamp))));
        vm.prank(owner);
        vm.expectRevert(TroyaXenia.BadConfig.selector);   // delisting a coin that was never listed
        safe.run(address(x), 0, abi.encodeCall(TroyaXenia.setAsset, (address(0x1234), address(0), 0, false)));
    }

    function test_rulesAreTheSafesOwn() public {
        // anyone can call configure, but it only ever writes the caller's own entry
        address[] memory none = new address[](0); uint32[] memory n32 = new uint32[](0);
        vm.prank(agent);
        x.configure(TroyaXenia.Rules(1_000, none, none, n32, none, address(0xF00), 1e30, 1e30, uint64(block.timestamp + 1)));
        (, uint16 slip,) = x.accounts(address(safe));
        assertEq(slip, 100);
        (uint256 today,) = x.allowance(address(safe), agent);
        assertEq(today, 1000e18);
    }

    function test_moduleNotEnabledMeansNothingMoves() public {
        MiniSafe other = new MiniSafe(owner);
        vm.deal(address(other), 1 ether);
        address[] memory a = new address[](2); a[0] = address(0); a[1] = address(nvda);
        address[] memory f = new address[](2); f[0] = address(ethFeed); f[1] = address(nvdaFeed);
        uint32[] memory ages = new uint32[](2); ages[0] = 3600; ages[1] = 3600;
        address[] memory r = new address[](1); r[0] = address(router);
        vm.prank(owner);   // rules written, module never enabled
        other.run(address(x), 0, abi.encodeCall(TroyaXenia.configure, (TroyaXenia.Rules(100, a, f, ages, r, agent, 1000e18, 3000e18, until))));
        vm.prank(agent);
        vm.expectRevert(bytes("GS104"));   // a Safe refuses a module it never enabled
        x.trade(address(other), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ()));
        assertEq(address(other).balance, 1 ether);
    }

    function testFuzz_guardHoldsForAnyFill(uint16 fill) public {
        fill = uint16(bound(fill, 5_000, 12_000));
        router.setFill(fill);
        vm.prank(agent);
        try x.trade(address(safe), address(router), address(0), address(nvda), 0.1 ether, abi.encodeCall(XRouter.buy, ())) returns (uint256, uint256 got) {
            uint256 fair = uint256(0.1 ether) * 2000 / 150;
            assertGe(got, fair * 9_900 / 10_000);
        } catch {
            assertLt(uint256(fill), 9_900);
        }
    }

    function testFuzz_neverOverTheDailyCap(uint96 a, uint96 b) public {
        vm.deal(address(safe), 100 ether);
        uint256 x1 = bound(a, 1e12, 0.5 ether);
        uint256 x2 = bound(b, 1e12, 1 ether);
        _buy(x1);
        vm.prank(agent);
        try x.trade(address(safe), address(router), address(0), address(nvda), x2, abi.encodeCall(XRouter.buy, ())) {} catch {}
        (uint256 today,) = x.allowance(address(safe), agent);
        (,, uint128 spentToday,,,) = x.agents(address(safe), agent);
        assertLe(uint256(spentToday), 1000e18);
        assertEq(today, 1000e18 - spentToday);
    }
}
