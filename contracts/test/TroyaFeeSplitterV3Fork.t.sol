// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TroyaFeeSplitter, TroyaFeeSplitterFactory} from "../src/TroyaFeeSplitter.sol";

// Pons v3 (live 1 Dec 2026): launchTokenInstant puts a coin straight into a Uniswap v4 pool behind the Pons meme hook.
// Fees build up in the hook; only Pons's allowlisted relay sweeps them into the v3 fee escrow; the recipient claims there.
// The same TroyaFeeSplitterFactory build, deployed with the v3 escrow as its escrow, must collect and split those fees.

struct SocialsV3 { string twitter; string telegram; string discord; string website; string farcaster; }
struct TokenParamsV3 {
    string name; string symbol; string logo; string description; SocialsV3 socials;
    address creatorFeeRecipient; uint16 creatorTaxBps; bool buybackEnabled; bytes32 expectedEconomics; bytes32 salt;
}
struct LaunchConfigV3 { uint256 supply; uint24 poolFee; int24 tickSpacing; int24 openingTick; bool enabled; }
struct LaunchedV3 {
    address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold;
    uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists;
}
struct PoolKeyV4 { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
struct SwapParamsV4 { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }

interface IPonsFactoryV3 {
    function launchFee() external view returns (uint256);
    function launchConfigCount() external view returns (uint256);
    function getLaunchConfig(uint256 id) external view returns (LaunchConfigV3 memory);
    function previewLaunchEconomics(uint256 launchConfigId, address pairToken) external view returns (bytes32);
    function snipeTaxSeconds() external view returns (uint256);
    function feeEscrow() external view returns (address);
    function hookOf(address token) external view returns (address);
    function getLaunchedToken(address token) external view returns (LaunchedV3 memory);
    function launchTokenInstant(TokenParamsV3 calldata params, uint256 launchConfigId, address pairToken, uint256 devBuyQuote, uint256 minDevBuyOut)
        external payable returns (address token, uint256 positionId);
    function transferCreatorFeeRecipient(address token, address newRecipient) external;
}

interface IPonsHookV3 {
    function feeSweepOperator() external view returns (address);
    function feeEscrow() external view returns (address);
    function pendingFees(bytes32 poolId, address token) external view returns (uint256);
    function pendingCreatorTax(bytes32 poolId, address token) external view returns (uint256);
}

interface IEscrowV3 {
    function balanceOf(address recipient) external view returns (uint256);
}

interface IPoolManagerV4 {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKeyV4 memory key, SwapParamsV4 memory params, bytes calldata hookData) external returns (int256 delta);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function sync(address currency) external;
}

/// A minimal v4 swapper (unlock → swap → settle/take), standing in for a trader's router.
contract V4Swapper {
    IPoolManagerV4 constant PM = IPoolManagerV4(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    uint160 constant MIN_SQRT = 4295128740;
    uint160 constant MAX_SQRT = 1461446703485210103287273052203988822378723970341;

    function buy(PoolKeyV4 memory key, address to) external payable returns (uint256 got) {
        got = abi.decode(PM.unlock(abi.encode(key, true, msg.value, to)), (uint256));
    }

    function sell(PoolKeyV4 memory key, uint256 amount, address to) external returns (uint256 got) {
        IERC20(key.currency1).transferFrom(msg.sender, address(this), amount);
        got = abi.decode(PM.unlock(abi.encode(key, false, amount, to)), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(PM), "pm only");
        (PoolKeyV4 memory key, bool zeroForOne, uint256 amountIn, address to) = abi.decode(data, (PoolKeyV4, bool, uint256, address));
        int256 delta = PM.swap(key, SwapParamsV4(zeroForOne, -int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        // what this swapper owes is negative, what it receives positive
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

/// Real Pons v3 on a Robinhood Chain (4663) fork: a coin launched with launchTokenInstant and a Troya splitter (from a factory
/// pointed at the v3 escrow) as its creator-fee recipient, traded in its v4 pool, swept by Pons's own relay, then collected
/// and split. Skipped, not failed, when the RPC cannot be reached. ROBINHOOD_FORK_RPC overrides the foundry.toml endpoint.
contract TroyaFeeSplitterV3ForkTest is Test {
    IPonsFactoryV3 constant PONS3 = IPonsFactoryV3(0x134216dE473810945cD63d6c874e7a5c42E64ced);
    address constant ESCROW_V3 = 0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C;
    address constant ESCROW_V2 = 0xd3AFEB2a57f70eF218Aa82451c51B2fb0416Ac9e;
    address constant HOOK_V3 = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    // Pons's fee relay (the hook's feeSweepOperator) and the wallet that calls it, as on chain (2 Dec 2026)
    address constant RELAY = 0x6a01D2e83C153e098AeF56814240393bb689Ca13;
    address constant RELAY_CALLER = 0x49BbF2b70955Fb3a106e084D4BFDa92d334573d2;

    TroyaFeeSplitterFactory factory;
    V4Swapper swapper;
    address treasury = makeAddr("troya-treasury");
    address creator = makeAddr("coin-creator");
    address trader = makeAddr("trader");

    function _fork() internal returns (bool) {
        string memory rpc = vm.envOr("ROBINHOOD_FORK_RPC", string("robinhood"));
        try vm.createSelectFork(rpc) {}
        catch {
            vm.skip(true, "Robinhood Chain RPC not reachable: fork test skipped");
            return false;
        }
        assertEq(block.chainid, 4663, "not Robinhood Chain");
        assertEq(PONS3.feeEscrow(), ESCROW_V3, "the v3 factory's escrow");
        assertEq(IPonsHookV3(HOOK_V3).feeEscrow(), ESCROW_V3, "the v3 hook's escrow");
        assertEq(IPonsHookV3(HOOK_V3).feeSweepOperator(), RELAY, "Pons's fee relay");
        factory = new TroyaFeeSplitterFactory(ESCROW_V3, treasury, address(this));
        swapper = new V4Swapper();
        return true;
    }

    function _config() internal view returns (uint256 id) {
        uint256 n = PONS3.launchConfigCount();
        for (uint256 i; i < n; ++i) if (PONS3.getLaunchConfig(i).enabled) return i;
        revert("no open Pons v3 launch config");
    }

    function _key(address token) internal view returns (PoolKeyV4 memory key, bytes32 poolId) {
        LaunchConfigV3 memory c = PONS3.getLaunchConfig(_config());
        key = PoolKeyV4(address(0), token, c.poolFee, c.tickSpacing, PONS3.hookOf(token));
        poolId = keccak256(abi.encode(key));
    }

    function _launch(address recipient, uint16 taxBps, uint256 devBuy) internal returns (address token) {
        uint256 cfg = _config();
        TokenParamsV3 memory p = TokenParamsV3({
            name: "Troya Split V3", symbol: "TSV3", logo: "", description: "fork test",
            socials: SocialsV3("", "", "", "", ""), creatorFeeRecipient: recipient, creatorTaxBps: taxBps, buybackEnabled: false,
            expectedEconomics: PONS3.previewLaunchEconomics(cfg, address(0)), salt: keccak256(abi.encode(recipient, taxBps, devBuy))
        });
        uint256 fee = PONS3.launchFee();
        vm.deal(creator, fee + devBuy + 1 ether);
        vm.prank(creator);
        (token,) = PONS3.launchTokenInstant{value: fee + devBuy}(p, cfg, address(0), devBuy, 0);
        LaunchedV3 memory l = PONS3.getLaunchedToken(token);
        assertEq(l.creatorFeeRecipient, recipient, "Pons stored the splitter as fee recipient");
        assertEq(l.curve, address(0), "no curve on v3");
        if (devBuy > 0) assertGt(IERC20(token).balanceOf(creator), 0, "the dev buy inside the launch paid out to the creator");
        // past the launch snipe tax
        vm.warp(block.timestamp + PONS3.snipeTaxSeconds() + 600);
        vm.roll(block.number + 10_000);
    }

    /// buys `ethIn` in the coin's v4 pool, sells everything back; returns the volume in ETH (in + out)
    function _trade(address token, uint256 ethIn) internal returns (uint256 volume) {
        (PoolKeyV4 memory key,) = _key(token);
        vm.deal(trader, ethIn);
        vm.startPrank(trader);
        uint256 got = swapper.buy{value: ethIn}(key, trader);
        IERC20(token).approve(address(swapper), got);
        uint256 out = swapper.sell(key, got, trader);
        vm.stopPrank();
        volume = ethIn + out;
    }

    /// Pons's relay sweeps the pool's fees into the v3 escrow, exactly as it does on chain (relay 0x02c2d838(poolId))
    function _relaySweep(bytes32 poolId) internal {
        vm.prank(RELAY_CALLER);
        (bool ok,) = RELAY.call(abi.encodeWithSelector(0x02c2d838, poolId));
        assertTrue(ok, "the relay sweep went through");
    }

    function _check(uint16 taxBps, uint16 troyaBps, uint256 devBuy) internal {
        bytes32 salt = keccak256(abi.encode("coin-v3", taxBps, devBuy));
        address splitter = factory.predict(creator, troyaBps, salt);
        assertEq(splitter.code.length, 0, "no code until there is something to collect");
        address token = _launch(splitter, taxBps, devBuy);
        (, bytes32 poolId) = _key(token);
        uint256 volume = _trade(token, 2 ether) + _trade(token, 1 ether);
        uint256 pf = IPonsHookV3(HOOK_V3).pendingFees(poolId, address(0));
        uint256 pt = IPonsHookV3(HOOK_V3).pendingCreatorTax(poolId, address(0));
        console2.log("volume wei", volume);
        console2.log("hook pendingFees", pf, "pendingCreatorTax", pt);
        assertGt(pf, 0, "the hook took its fee");

        // before Pons sweeps, a collect finds nothing in the escrow: nothing moves, nothing breaks
        uint256 c0 = creator.balance;
        factory.deployAndCollect(creator, troyaBps, salt, new address[](0), new address[](0));
        assertEq(creator.balance, c0, "nothing to collect before the sweep");
        assertEq(treasury.balance, 0);

        _relaySweep(poolId);
        uint256 credited = IEscrowV3(ESCROW_V3).balanceOf(splitter);
        console2.log("credited to the splitter in the v3 escrow", credited);
        // Pons rounds its 30% down, so the creator's 70% can be a wei above the floor
        assertApproxEqAbs(credited, pf * 7_000 / 10_000 + pt, 2, "the escrow credit is 70% of the hook fee plus the whole creator tax");
        assertEq(IEscrowV3(ESCROW_V2).balanceOf(splitter), 0, "nothing in the v2 escrow");

        c0 = creator.balance;
        TroyaFeeSplitter(payable(splitter)).collect(new address[](0), new address[](0));
        _assertSplit(volume, creator.balance - c0, taxBps, troyaBps);
        assertEq(splitter.balance, 0);
        assertEq(IEscrowV3(ESCROW_V3).balanceOf(splitter), 0);

        // the creator cannot point the coin's fees away from the splitter: only the current recipient may, and the
        // splitter has no function for it
        vm.prank(creator);
        vm.expectRevert();
        PONS3.transferCreatorFeeRecipient(token, creator);
    }

    function _assertSplit(uint256 volume, uint256 toCreator, uint16 taxBps, uint16 troyaBps) internal view {
        uint256 toTroya = treasury.balance;
        uint256 income = toTroya + toCreator;
        console2.log("creator income wei", income, "troya", toTroya);
        assertGt(toTroya, 0, "Troya got its share");
        assertEq(toTroya, income * troyaBps / 10_000, "exact split");
        // creator income per unit of volume: 70% of the 1% hook fee plus the creator tax (taken on the ETH side)
        assertApproxEqRel(income * 10_000 / volume, 70 + uint256(taxBps), 0.08e18, "creator income ~ (0.7% + tax) of volume");
        // Troya's share: 0.1% of volume
        assertApproxEqRel(toTroya * 1_000_000 / volume, 1_000, 0.08e18, "Troya ~ 0.1% of volume");
    }

    function test_ForkV3_NoTax() public {
        if (!_fork()) return;
        _check(0, 1428, 0); // 10 / 70
    }

    function test_ForkV3_TwoPercentTax_DevBuy() public {
        if (!_fork()) return;
        _check(200, 370, 0.01 ether); // 10 / 270, with a dev buy inside the launch
    }

    /// a splitter from the v2 factory as the fee recipient of a v3 coin would strand the fees: its collect only claims from
    /// the v2 escrow, while the v3 relay credits the v3 escrow. This is why Troya uses a second factory for v3.
    function test_ForkV3_V2SplitterWouldStrand() public {
        if (!_fork()) return;
        TroyaFeeSplitterFactory v2f = new TroyaFeeSplitterFactory(ESCROW_V2, treasury, address(this));
        bytes32 salt = keccak256("v2-on-v3");
        address splitter = v2f.predict(creator, 1428, salt);
        address token = _launch(splitter, 0, 0);
        (, bytes32 poolId) = _key(token);
        _trade(token, 1 ether);
        _relaySweep(poolId);
        uint256 stuck = IEscrowV3(ESCROW_V3).balanceOf(splitter);
        assertGt(stuck, 0);
        v2f.deployAndCollect(creator, 1428, salt, new address[](0), new address[](0));
        assertEq(IEscrowV3(ESCROW_V3).balanceOf(splitter), stuck, "the v2 splitter never reaches the v3 escrow");
        assertEq(treasury.balance, 0);
    }
}
