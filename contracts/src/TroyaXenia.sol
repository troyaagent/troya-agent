// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IXeniaFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
    function decimals() external view returns (uint8);
}

interface IXeniaSafe {
    function execTransactionFromModuleReturnData(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool success, bytes memory returnData);
    function isOwner(address owner) external view returns (bool);
    function enableModule(address module) external;
}

/// @title TroyaXenia (Troya V11 F75, Xenia)
/// @notice Xenia was the Greek law of the guest: a guest is fed and sheltered, and a guest never takes what is the host's.
///         This is a Safe module. The coins stay in the user's own Safe; an agent (for Troya, the user's Agent Wallet
///         key) is a guest that may only swap, inside limits the Safe itself wrote here:
///         - which coins (each with a Chainlink USD feed) and which routers,
///         - how much a UTC day and how much in total, in USD, for each agent,
///         - until when each agent may act,
///         - the worst fill against Chainlink (the price guard),
///         - one switch that stops every agent at once, which any owner of the Safe can pull alone.
///         The agent can never send, withdraw, approve for itself, change a limit or touch a coin off the list. The
///         module holds nothing and has no owner. Not audited.
contract TroyaXenia is ReentrancyGuard {
    address public constant ETH = address(0);
    uint256 private constant BPS = 10_000;
    uint256 private constant DAY = 1 days;
    uint16 public constant MAX_SLIPPAGE_BPS = 1_000;
    uint256 public constant MAX_ASSETS = 16;

    struct Asset {
        address feed;      // Chainlink AggregatorV3, priced in USD
        uint32 maxAge;     // seconds a price may be old before trades stop
        uint8 tokenDecimals;
        bool listed;
    }

    struct Agent {
        uint128 dailyUsd;    // 18 decimals, 0 = not an agent
        uint128 totalUsd;    // 18 decimals, the whole budget of this grant
        uint128 spentToday;  // 18 decimals
        uint128 spentTotal;  // 18 decimals
        uint64 until;        // unix seconds
        uint32 day;          // the UTC day spentToday belongs to
    }

    /// @notice The rules a Safe writes in one call.
    struct Rules {
        uint16 maxSlippageBps;
        address[] assets;
        address[] feeds;
        uint32[] maxAges;
        address[] routers;
        address agent;
        uint128 dailyUsd;
        uint128 totalUsd;
        uint64 until;
    }

    struct Account {
        bool stopped;
        uint16 maxSlippageBps;
        bool configured;
    }

    mapping(address => Account) public accounts;                          // safe =>
    mapping(address => mapping(address => Asset)) public assets;          // safe => asset =>
    mapping(address => address[]) internal assetLists;                    // safe =>
    mapping(address => mapping(address => bool)) public routers;          // safe => router =>
    mapping(address => mapping(address => Agent)) public agents;          // safe => agent =>

    event Configured(address indexed safe, uint16 maxSlippageBps);
    event AssetSet(address indexed safe, address asset, address feed, uint32 maxAge, bool listed);
    event RouterSet(address indexed safe, address router, bool allowed);
    event AgentSet(address indexed safe, address indexed agent, uint128 dailyUsd, uint128 totalUsd, uint64 until);
    event Stopped(address indexed safe, address by);
    event Resumed(address indexed safe);
    event Traded(
        address indexed safe,
        address indexed agent,
        address router,
        address tokenIn,
        address tokenOut,
        uint256 spent,
        uint256 got,
        uint256 usd
    );

    error IsStopped();
    error NotAgent();
    error Expired();
    error RouterNotAllowed();
    error AssetNotListed();
    error SameAsset();
    error BadPrice(address asset);
    error StalePrice(address asset);
    error OverDaily(uint256 wouldBe, uint256 dailyUsd);
    error OverBudget(uint256 wouldBe, uint256 totalUsd);
    error SwapFailed();
    error ApproveFailed();
    error SpentTooMuch();
    error OtherAssetMoved(address asset);
    error PriceGuard(uint256 got, uint256 minOut);
    error BadConfig();
    error NotOwner();

    /* ---------- the Safe writes its own rules (msg.sender is the Safe) ---------- */

    /// @notice Everything at once, for the transaction that makes or upgrades a Safe. Safe to call again: listed assets
    ///         and routers are added or updated, the agent grant starts over.
    function configure(Rules calldata r) external {
        if (r.assets.length != r.feeds.length || r.feeds.length != r.maxAges.length) revert BadConfig();
        _setSlippage(msg.sender, r.maxSlippageBps);
        for (uint256 i; i < r.assets.length; i++) _setAsset(msg.sender, r.assets[i], r.feeds[i], r.maxAges[i], true);
        for (uint256 i; i < r.routers.length; i++) _setRouter(msg.sender, r.routers[i], true);
        if (r.agent != address(0)) _setAgent(msg.sender, r.agent, r.dailyUsd, r.totalUsd, r.until);
    }

    function setSlippage(uint16 maxSlippageBps) external {
        _setSlippage(msg.sender, maxSlippageBps);
    }

    function setAsset(address asset, address feed, uint32 maxAge, bool listed) external {
        _setAsset(msg.sender, asset, feed, maxAge, listed);
    }

    function setRouter(address router, bool allowed) external {
        _setRouter(msg.sender, router, allowed);
    }

    /// @notice Grant (or with dailyUsd 0, take back) an agent. A new grant starts its counters at zero.
    function setAgent(address agent, uint128 dailyUsd, uint128 totalUsd, uint64 until) external {
        _setAgent(msg.sender, agent, dailyUsd, totalUsd, until);
    }

    /// @notice The one switch: any single owner of the Safe (no other signature needed), or the Safe itself, stops every
    ///         agent at once. Works even when a price feed is stale.
    function stop(address safe) external {
        if (msg.sender != safe && !IXeniaSafe(safe).isOwner(msg.sender)) revert NotOwner();
        accounts[safe].stopped = true;
        emit Stopped(safe, msg.sender);
    }

    /// @notice Starting again takes the Safe's own threshold.
    function resume() external {
        accounts[msg.sender].stopped = false;
        emit Resumed(msg.sender);
    }

    /* ---------- the guest's one power ---------- */

    /// @notice Swap `amountIn` of `tokenIn` held by `safe` for `tokenOut` through a router the Safe allowed, with `data`.
    ///         The router gets exactly `amountIn` (as ETH value, or an allowance set back to zero in the same call). What
    ///         left and what came back are read from the Safe's own balances, every other listed coin must be untouched,
    ///         and the fill is judged against Chainlink.
    function trade(
        address safe,
        address router,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        bytes calldata data
    ) external nonReentrant returns (uint256 spent, uint256 got) {
        if (accounts[safe].stopped) revert IsStopped();
        Agent storage ag = agents[safe][msg.sender];
        if (ag.dailyUsd == 0) revert NotAgent();
        if (block.timestamp > ag.until) revert Expired();
        if (!routers[safe][router]) revert RouterNotAllowed();
        if (tokenIn == tokenOut) revert SameAsset();
        if (!assets[safe][tokenIn].listed || !assets[safe][tokenOut].listed) revert AssetNotListed();

        uint32 today = uint32(block.timestamp / DAY);
        if (ag.day != today) {
            ag.day = today;
            ag.spentToday = 0;
        }
        _checkBudget(ag, valueUsd(safe, tokenIn, amountIn));

        (spent, got) = _swapAndMeasure(safe, router, tokenIn, tokenOut, amountIn, data);

        uint256 usd = valueUsd(safe, tokenIn, spent);
        _guard(safe, tokenOut, usd, got);
        ag.spentToday += uint128(usd);
        ag.spentTotal += uint128(usd);
        emit Traded(safe, msg.sender, router, tokenIn, tokenOut, spent, got, usd);
    }

    /* ---------- reading ---------- */

    /// @notice USD value (18 decimals) of `amount` base units of `asset`, from the feed `safe` listed for it.
    function valueUsd(address safe, address asset, uint256 amount) public view returns (uint256) {
        if (amount == 0) return 0;
        Asset memory a = assets[safe][asset];
        if (!a.listed) revert AssetNotListed();
        (uint256 px, uint8 fd) = _price(asset, a);
        return (amount * px * 1e18) / (10 ** (uint256(a.tokenDecimals) + fd));
    }

    /// @notice Base units of `asset` worth `usd` (18 decimals).
    function unitsFor(address safe, address asset, uint256 usd) public view returns (uint256) {
        Asset memory a = assets[safe][asset];
        if (!a.listed) revert AssetNotListed();
        (uint256 px, uint8 fd) = _price(asset, a);
        return (usd * (10 ** (uint256(a.tokenDecimals) + fd))) / (px * 1e18);
    }

    function assetCount(address safe) external view returns (uint256) {
        return assetLists[safe].length;
    }

    function assetAt(address safe, uint256 i) external view returns (address) {
        return assetLists[safe][i];
    }

    /// @notice What `agent` may still spend for `safe`, in USD (18 decimals), today and in total. Zero when stopped,
    ///         expired or not an agent.
    function allowance(address safe, address agent) external view returns (uint256 today, uint256 total) {
        Agent memory ag = agents[safe][agent];
        if (accounts[safe].stopped || ag.dailyUsd == 0 || block.timestamp > ag.until) return (0, 0);
        uint256 spentToday = ag.day == uint32(block.timestamp / DAY) ? ag.spentToday : 0;
        total = ag.totalUsd > ag.spentTotal ? ag.totalUsd - ag.spentTotal : 0;
        today = ag.dailyUsd > spentToday ? ag.dailyUsd - spentToday : 0;
        if (today > total) today = total;
    }

    /* ---------- internals ---------- */

    function _checkBudget(Agent storage ag, uint256 usd) internal view {
        uint256 d = uint256(ag.spentToday) + usd;
        if (d > ag.dailyUsd) revert OverDaily(d, ag.dailyUsd);
        uint256 t = uint256(ag.spentTotal) + usd;
        if (t > ag.totalUsd) revert OverBudget(t, ag.totalUsd);
    }

    /// @dev Balances of every listed coin before; the swap; then what left, what came back, and nothing else gone.
    function _swapAndMeasure(
        address safe,
        address router,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        bytes calldata data
    ) internal returns (uint256 spent, uint256 got) {
        uint256[] memory before = _snapshot(safe);
        uint256 inBefore = _balance(safe, tokenIn);
        uint256 outBefore = _balance(safe, tokenOut);
        _swap(safe, router, tokenIn, amountIn, data);
        spent = _less(inBefore, _balance(safe, tokenIn));
        if (spent > amountIn) revert SpentTooMuch();
        got = _less(_balance(safe, tokenOut), outBefore);
        _untouched(safe, tokenIn, before);
    }

    function _snapshot(address safe) internal view returns (uint256[] memory before) {
        address[] storage list = assetLists[safe];
        before = new uint256[](list.length);
        for (uint256 i; i < list.length; i++) before[i] = _balance(safe, list[i]);
    }

    function _untouched(address safe, address tokenIn, uint256[] memory before) internal view {
        address[] storage list = assetLists[safe];
        for (uint256 i; i < list.length; i++) {
            address a = list[i];
            if (a != tokenIn && _balance(safe, a) < before[i]) revert OtherAssetMoved(a);
        }
    }

    function _less(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : 0;
    }

    function _swap(address safe, address router, address tokenIn, uint256 amountIn, bytes calldata data) internal {
        if (tokenIn == ETH) {
            _exec(safe, router, amountIn, data, SwapFailed.selector);
            return;
        }
        // tokens that refuse a non-zero to non-zero approval: go through zero first
        if (IERC20(tokenIn).allowance(safe, router) != 0) _approve(safe, tokenIn, router, 0);
        _approve(safe, tokenIn, router, amountIn);
        _exec(safe, router, 0, data, SwapFailed.selector);
        _approve(safe, tokenIn, router, 0);
    }

    function _approve(address safe, address token, address spender, uint256 amount) internal {
        bytes memory ret = _exec(safe, token, 0, abi.encodeCall(IERC20.approve, (spender, amount)), ApproveFailed.selector);
        if (ret.length != 0 && !abi.decode(ret, (bool))) revert ApproveFailed();
    }

    function _exec(address safe, address to, uint256 value, bytes memory data, bytes4 err) internal returns (bytes memory ret) {
        bool ok;
        (ok, ret) = IXeniaSafe(safe).execTransactionFromModuleReturnData(to, value, data, 0);
        if (!ok) {
            assembly {
                mstore(0, err)
                revert(0, 4)
            }
        }
    }

    function _guard(address safe, address tokenOut, uint256 usdSpent, uint256 got) internal view {
        uint256 fair = unitsFor(safe, tokenOut, usdSpent);
        uint256 minOut = (fair * (BPS - accounts[safe].maxSlippageBps)) / BPS;
        if (got < minOut) revert PriceGuard(got, minOut);
    }

    function _setSlippage(address safe, uint16 bps) internal {
        if (bps == 0 || bps > MAX_SLIPPAGE_BPS) revert BadConfig();
        accounts[safe].maxSlippageBps = bps;
        accounts[safe].configured = true;
        emit Configured(safe, bps);
    }

    function _setAsset(address safe, address asset, address feed, uint32 maxAge, bool listed) internal {
        if (listed && (feed == address(0) || maxAge == 0)) revert BadConfig();
        // a router can never also be a listed coin: a "swap" through a coin would be a transfer of it
        if (routers[safe][asset] || asset == safe || asset == address(this)) revert BadConfig();
        Asset storage cur = assets[safe][asset];
        if (!listed && cur.feed == address(0)) revert BadConfig();
        if (cur.feed == address(0)) {
            if (assetLists[safe].length >= MAX_ASSETS) revert BadConfig();
            assetLists[safe].push(asset);
        }
        uint8 dec = asset == ETH ? 18 : IERC20Metadata(asset).decimals();
        // a delisted coin keeps a non-zero feed so it is never pushed twice; it is still watched by trade()
        assets[safe][asset] = Asset({feed: feed == address(0) ? cur.feed : feed, maxAge: maxAge, tokenDecimals: dec, listed: listed});
        emit AssetSet(safe, asset, feed, maxAge, listed);
    }

    function _setRouter(address safe, address router, bool allowed) internal {
        if (allowed && (router == ETH || router == safe || router == address(this) || assets[safe][router].feed != address(0))) {
            revert BadConfig();
        }
        routers[safe][router] = allowed;
        emit RouterSet(safe, router, allowed);
    }

    function _setAgent(address safe, address agent, uint128 dailyUsd, uint128 totalUsd, uint64 until) internal {
        if (agent == address(0) || agent == safe) revert BadConfig();
        if (dailyUsd != 0 && (totalUsd < dailyUsd || until <= block.timestamp)) revert BadConfig();
        if (dailyUsd == 0) delete agents[safe][agent];
        else agents[safe][agent] = Agent({dailyUsd: dailyUsd, totalUsd: totalUsd, spentToday: 0, spentTotal: 0, until: until, day: 0});
        emit AgentSet(safe, agent, dailyUsd, totalUsd, until);
    }

    function _price(address asset, Asset memory a) internal view returns (uint256 px, uint8 fd) {
        (, int256 answer,, uint256 updatedAt,) = IXeniaFeed(a.feed).latestRoundData();
        if (answer <= 0) revert BadPrice(asset);
        if (block.timestamp > updatedAt + a.maxAge) revert StalePrice(asset);
        return (uint256(answer), IXeniaFeed(a.feed).decimals());
    }

    function _balance(address safe, address asset) internal view returns (uint256) {
        return asset == ETH ? safe.balance : IERC20(asset).balanceOf(safe);
    }
}

/// @notice Called by a new Safe's setup() with DELEGATECALL, so it runs as the Safe: it enables the Xenia module and writes
///         the first rules in the same transaction that makes the Safe. Keeps no state of its own.
contract TroyaXeniaSetup {
    address private immutable self;

    constructor() {
        self = address(this);
    }

    function enable(address module, TroyaXenia.Rules calldata r) external {
        require(address(this) != self, "delegatecall only");
        IXeniaSafe(address(this)).enableModule(module);
        TroyaXenia(module).configure(r);
    }
}
