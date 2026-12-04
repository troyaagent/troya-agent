// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TroyaFeeSplitterV3, TroyaFeeSplitterFactoryV3} from "../src/TroyaFeeSplitterV3.sol";

// Troya's "buyback & burn" on Pons v3 (lynx_evo's idea, 4 Dec 2026). A coin launched with Pons buyback on spends part of
// its creator fees buying itself back; Pons locks the coins it buys in its buyback vault, vesting to the coin's creator-fee
// recipient over five years. With a TroyaFeeSplitterV3 as that recipient, every vested part is burned (releaseBurnCreator
// sends it to 0x…dEaD) and a bought-back coin can never be split to anyone.

struct SocialsB { string twitter; string telegram; string discord; string website; string farcaster; }
struct TokenParamsB {
    string name; string symbol; string logo; string description; SocialsB socials;
    address creatorFeeRecipient; uint16 creatorTaxBps; bool buybackEnabled; bytes32 expectedEconomics; bytes32 salt;
}
struct LaunchConfigB { uint256 supply; uint24 poolFee; int24 tickSpacing; int24 openingTick; bool enabled; }
struct LaunchedB {
    address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold;
    uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists;
}
struct PoolKeyB { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
struct SwapParamsB { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }

interface IPonsFactoryB {
    function launchFee() external view returns (uint256);
    function launchConfigCount() external view returns (uint256);
    function getLaunchConfig(uint256 id) external view returns (LaunchConfigB memory);
    function previewLaunchEconomics(uint256 launchConfigId, address pairToken) external view returns (bytes32);
    function snipeTaxSeconds() external view returns (uint256);
    function hookOf(address token) external view returns (address);
    function getLaunchedToken(address token) external view returns (LaunchedB memory);
    function launchTokenInstant(TokenParamsB calldata params, uint256 launchConfigId, address pairToken, uint256 devBuyQuote, uint256 minDevBuyOut)
        external payable returns (address token, uint256 positionId);
    function transferCreatorFeeRecipient(address token, address newRecipient) external;
}

interface IPonsHookB {
    function buybackVault() external view returns (address);
    function pendingFees(bytes32 poolId, address token) external view returns (uint256);
    function pendingCreatorTax(bytes32 poolId, address token) external view returns (uint256);
    function pendingBuyback(bytes32 poolId, address token) external view returns (uint256);
}

interface IVaultB {
    function totalLocked(address token) external view returns (uint256);
    function totalReleased(address token) external view returns (uint256);
    function releasable(address token) external view returns (uint256);
    function release(address token) external returns (uint256);
}

interface IEscrowB {
    function balanceOf(address recipient) external view returns (uint256);
}

interface IPoolManagerB {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKeyB memory key, SwapParamsB memory params, bytes calldata hookData) external returns (int256 delta);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function sync(address currency) external;
}

/// A minimal v4 swapper (unlock → swap → settle/take), standing in for a trader's router.
contract V4SwapperB {
    IPoolManagerB constant PM = IPoolManagerB(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    uint160 constant MIN_SQRT = 4295128740;
    uint160 constant MAX_SQRT = 1461446703485210103287273052203988822378723970341;

    function buy(PoolKeyB memory key, address to) external payable returns (uint256 got) {
        got = abi.decode(PM.unlock(abi.encode(key, true, msg.value, to)), (uint256));
    }

    function sell(PoolKeyB memory key, uint256 amount, address to) external returns (uint256 got) {
        IERC20(key.currency1).transferFrom(msg.sender, address(this), amount);
        got = abi.decode(PM.unlock(abi.encode(key, false, amount, to)), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(PM), "pm only");
        (PoolKeyB memory key, bool zeroForOne, uint256 amountIn, address to) = abi.decode(data, (PoolKeyB, bool, uint256, address));
        int256 delta = PM.swap(key, SwapParamsB(zeroForOne, -int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        if (zeroForOne) {
            PM.settle{value: uint256(uint128(-d0))}();
            PM.take(key.currency1, to, uint256(uint128(d1)));
            return abi.encode(uint256(uint128(d1)));
        }
        PM.sync(key.currency1);
        IERC20(key.currency1).transfer(address(PM), uint256(uint128(-d1)));
        PM.settle();
        PM.take(address(0), to, uint256(uint128(d0)));
        return abi.encode(uint256(uint128(d0)));
    }

    receive() external payable {}
}

contract TroyaFeeSplitterV3BurnForkTest is Test {
    IPonsFactoryB constant PONS3 = IPonsFactoryB(0x134216dE473810945cD63d6c874e7a5c42E64ced);
    address constant ESCROW_V3 = 0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C;
    address constant HOOK_V3 = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address constant VAULT = 0x18CDfF81E5Ae2a3ea6833F4B67450C6fDCe6E980;
    address constant RELAY = 0x6a01D2e83C153e098AeF56814240393bb689Ca13;
    address constant RELAY_CALLER = 0x49BbF2b70955Fb3a106e084D4BFDa92d334573d2;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    TroyaFeeSplitterFactoryV3 factory;
    V4SwapperB swapper;
    address treasury = makeAddr("troya-treasury");
    address creator = makeAddr("coin-creator");
    address trader = makeAddr("trader");
    address stranger = makeAddr("stranger");

    function _fork() internal returns (bool) {
        string memory rpc = vm.envOr("ROBINHOOD_FORK_RPC", string("robinhood"));
        try vm.createSelectFork(rpc) {}
        catch {
            vm.skip(true, "Robinhood Chain RPC not reachable: fork test skipped");
            return false;
        }
        assertEq(block.chainid, 4663, "not Robinhood Chain");
        assertEq(IPonsHookB(HOOK_V3).buybackVault(), VAULT, "the hook's buyback vault");
        factory = new TroyaFeeSplitterFactoryV3(ESCROW_V3, VAULT, treasury, address(this));
        swapper = new V4SwapperB();
        return true;
    }

    function _config() internal view returns (uint256 id) {
        uint256 n = PONS3.launchConfigCount();
        for (uint256 i; i < n; ++i) if (PONS3.getLaunchConfig(i).enabled) return i;
        revert("no open Pons v3 launch config");
    }

    function _key(address token) internal view returns (PoolKeyB memory key, bytes32 poolId) {
        LaunchConfigB memory c = PONS3.getLaunchConfig(_config());
        key = PoolKeyB(address(0), token, c.poolFee, c.tickSpacing, PONS3.hookOf(token));
        poolId = keccak256(abi.encode(key));
    }

    function _launch(address recipient, uint16 taxBps, bool buyback) internal returns (address token) {
        uint256 cfg = _config();
        TokenParamsB memory p = TokenParamsB({
            name: "Troya Burn V3", symbol: "TBV3", logo: "", description: "fork test",
            socials: SocialsB("", "", "", "", ""), creatorFeeRecipient: recipient, creatorTaxBps: taxBps, buybackEnabled: buyback,
            expectedEconomics: PONS3.previewLaunchEconomics(cfg, address(0)), salt: keccak256(abi.encode(recipient, taxBps, buyback))
        });
        uint256 fee = PONS3.launchFee();
        vm.deal(creator, fee + 1 ether);
        vm.prank(creator);
        (token,) = PONS3.launchTokenInstant{value: fee}(p, cfg, address(0), 0, 0);
        LaunchedB memory l = PONS3.getLaunchedToken(token);
        assertEq(l.creatorFeeRecipient, recipient, "Pons stored the splitter as fee recipient");
        assertEq(l.buybackEnabled, buyback, "Pons stored the buyback switch");
        vm.warp(block.timestamp + PONS3.snipeTaxSeconds() + 600);
        vm.roll(block.number + 10_000);
    }

    function _trade(address token, uint256 ethIn) internal {
        (PoolKeyB memory key,) = _key(token);
        vm.deal(trader, ethIn);
        vm.startPrank(trader);
        uint256 got = swapper.buy{value: ethIn}(key, trader);
        IERC20(token).approve(address(swapper), got);
        swapper.sell(key, got, trader);
        vm.stopPrank();
    }

    /// Pons's relay: sweepQuote (0x02c2d838) for a pool whose fees are all ETH with no buyback earmark, sweepPool
    /// (0x431d17b7) for a buyback pool, priced by the relay's guard against the pool's TWAP
    function _relaySweep(bytes32 poolId) internal returns (bool ok) {
        bool buyback = IPonsHookB(HOOK_V3).pendingBuyback(poolId, address(0)) > 0;
        vm.prank(RELAY_CALLER);
        bytes memory ret;
        (ok, ret) = RELAY.call(abi.encodeWithSelector(buyback ? bytes4(0x431d17b7) : bytes4(0x02c2d838), poolId));
        if (!ok) console2.logBytes(ret);
    }

    // the coin under test, kept in storage (the flow has more values than the stack holds)
    address sp;
    address tk;
    bytes32 sl;
    uint256 coins0;

    /// buyback on, Troya's splitter as recipient: fees build a buyback, Pons locks the coins bought, and only a burn can
    /// ever take them out
    function _burnFlow(uint16 taxBps, uint16 troyaBps) internal {
        sl = keccak256(abi.encode("burn", taxBps, troyaBps));
        sp = factory.predict(creator, troyaBps, sl);
        tk = _launch(sp, taxBps, true);
        coins0 = IERC20(tk).balanceOf(creator);
        _lockStep();
        _ethStep(troyaBps);
        _vestBurnStep();
        _strayStep();
        // the creator cannot point the coin's fees (and with them the vest) away from the splitter
        vm.prank(creator);
        vm.expectRevert();
        PONS3.transferCreatorFeeRecipient(tk, creator);
    }

    function _lockStep() internal {
        (, bytes32 poolId) = _key(tk);
        // trades spread over time, so the pool's TWAP the relay prices the buyback against has formed
        for (uint256 i; i < 30; ++i) {
            _trade(tk, 0.1 ether);
            vm.warp(block.timestamp + 10 minutes);
            vm.roll(block.number + 600);
        }
        uint256 pb = IPonsHookB(HOOK_V3).pendingBuyback(poolId, address(0));
        console2.log("hook pendingFees", IPonsHookB(HOOK_V3).pendingFees(poolId, address(0)), "pendingBuyback", pb);
        assertGt(pb, 0, "the hook earmarked a buyback");
        assertTrue(_relaySweep(poolId), "Pons's relay sweeps a buyback pool");
        uint256 locked = IVaultB(VAULT).totalLocked(tk);
        console2.log("coins locked in the buyback vault", locked);
        assertGt(locked, 0, "the buyback bought coins and locked them");
    }

    function _ethStep(uint16 troyaBps) internal {
        uint256 credited = IEscrowB(ESCROW_V3).balanceOf(sp);
        console2.log("ETH credited to the splitter", credited);
        uint256 c0 = creator.balance;
        uint256 t0 = treasury.balance;
        factory.deployAndCollect(creator, troyaBps, sl, new address[](0));
        uint256 toCreator = creator.balance - c0;
        uint256 toTroya = treasury.balance - t0;
        assertEq(toTroya, (toCreator + toTroya) * troyaBps / 10_000, "exact ETH split");
        if (credited > 0) assertGt(toCreator, 0, "the creator's ETH share arrived");
        assertEq(IERC20(tk).balanceOf(creator), coins0, "the creator got no coins from the buyback");
    }

    function _vestBurnStep() internal {
        TroyaFeeSplitterV3 s = TroyaFeeSplitterV3(payable(sp));
        // the vault pays only its beneficiaries: a stranger cannot release the vest to anyone
        vm.prank(stranger);
        vm.expectRevert();
        IVaultB(VAULT).release(tk);
        // a year on, part of the lock has vested; anyone can burn it through the splitter
        vm.warp(block.timestamp + 365 days);
        uint256 vested = s.burnable(tk);
        console2.log("vested after a year", vested);
        assertGt(vested, 0, "part of the buyback vested");
        uint256 dead0 = IERC20(tk).balanceOf(DEAD);
        vm.prank(stranger);
        (uint256 released, uint256 burned) = s.releaseAndBurn(tk);
        console2.log("released", released, "burned", burned);
        assertGt(burned, 0, "the vested coins were burned");
        assertEq(IERC20(tk).balanceOf(DEAD) - dead0, burned, "the burn went to 0x...dEaD");
        assertEq(IERC20(tk).balanceOf(creator), coins0, "the creator got none of the coins");
        assertEq(IERC20(tk).balanceOf(stranger), 0, "the caller got none of the coins");
        assertEq(IERC20(tk).balanceOf(treasury), 0, "Troya got none of the coins");
    }

    function _strayStep() internal {
        TroyaFeeSplitterV3 s = TroyaFeeSplitterV3(payable(sp));
        // a bought-back coin that reaches the splitter another way is burned, never split
        deal(tk, sp, 1e18);
        uint256 dead1 = IERC20(tk).balanceOf(DEAD);
        address[] memory toks = new address[](1);
        toks[0] = tk;
        s.collect(toks);
        assertEq(IERC20(tk).balanceOf(DEAD) - dead1, 1e18, "collect burns a bought-back coin");
        assertEq(IERC20(tk).balanceOf(creator), coins0, "still none to the creator");
        deal(tk, sp, 5e17);
        s.split(tk);
        assertEq(IERC20(tk).balanceOf(DEAD) - dead1, 15e17, "split burns it too");
    }

    function test_ForkV3Burn_NoTax() public {
        if (!_fork()) return;
        _burnFlow(0, 1428);
    }

    function test_ForkV3Burn_TwoPercentTax() public {
        if (!_fork()) return;
        _burnFlow(200, 370);
    }

    function test_ForkV3Burn_Holder() public {
        if (!_fork()) return;
        _burnFlow(0, 0); // a 1M $TROYA holder: Troya takes nothing, the burn works the same
    }

    /// buyback off: the V3 splitter splits ETH like the earlier build, and refuses to burn a coin Pons never bought back
    function test_ForkV3NoBuyback_SplitsAndRefusesBurn() public {
        if (!_fork()) return;
        bytes32 salt = keccak256("no-buyback");
        address splitter = factory.predict(creator, 1428, salt);
        address token = _launch(splitter, 0, false);
        (, bytes32 poolId) = _key(token);
        _trade(token, 1 ether);
        assertEq(IPonsHookB(HOOK_V3).pendingBuyback(poolId, address(0)), 0, "no buyback earmarked");
        assertTrue(_relaySweep(poolId), "the relay sweeps it");
        assertEq(IVaultB(VAULT).totalLocked(token), 0, "nothing locked");
        uint256 c0 = creator.balance;
        factory.deployAndCollect(creator, 1428, salt, new address[](0));
        assertGt(creator.balance - c0, 0, "creator paid");
        assertGt(treasury.balance, 0, "Troya paid");
        deal(token, splitter, 1e18);
        vm.expectRevert(TroyaFeeSplitterV3.NotABuybackCoin.selector);
        TroyaFeeSplitterV3(payable(splitter)).burnCoin(token);
        // a coin with no buyback is split like any other token, never burned
        TroyaFeeSplitterV3(payable(splitter)).split(token);
        assertGt(IERC20(token).balanceOf(creator), 0, "split to the creator");
    }
}
