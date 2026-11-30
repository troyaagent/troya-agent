// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IAggregatorV3 {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
    function decimals() external view returns (uint8);
}

/// @title TroyaRulesVault (Troya V11 F77, Cattle of the Sun)
/// @notice In the Odyssey the cattle of the Sun were the one thing the crew was told never to touch, and touching them sank
///         every ship. This vault lets an agent trade for its owner while three rules are enforced by the contract itself,
///         so no server, key or prompt can break them:
///         1. The principal: after every trade the vault's value, priced by Chainlink, is at least `principalUsd`.
///         2. The loss breaker: when the value falls more than `maxDrawdownBps` below its high-water mark, the vault
///            freezes and the agent cannot trade until the owner unfreezes it.
///         3. The price guard: a trade that fills worse than the oracle price minus `maxSlippageBps` reverts.
///         The owner can withdraw everything at any time. The agent can only call trade(), through a router the owner
///         allowed, between assets the owner listed with a Chainlink feed. Not audited.
contract TroyaRulesVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    address public constant ETH = address(0);
    uint256 private constant BPS = 10_000;

    struct Asset {
        address feed;      // Chainlink AggregatorV3, priced in USD
        uint32 maxAge;     // seconds a price may be old before trades stop
        uint8 tokenDecimals;
        bool listed;
    }

    address public immutable owner;
    address public agent;
    uint256 public principalUsd;     // 18 decimals
    uint16 public maxDrawdownBps;    // the loss breaker
    uint16 public maxSlippageBps;    // the price guard
    uint256 public highWaterUsd;     // 18 decimals
    bool public frozen;

    mapping(address => Asset) public assets;
    address[] public assetList;
    mapping(address => bool) public routers;

    event Traded(address indexed router, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 navUsd);
    event Frozen(uint256 navUsd, uint256 highWaterUsd);
    event Unfrozen(uint256 navUsd);
    event RulesSet(uint256 principalUsd, uint16 maxDrawdownBps, uint16 maxSlippageBps);
    event AgentSet(address agent);
    event RouterSet(address router, bool allowed);
    event AssetSet(address asset, address feed, uint32 maxAge, bool listed);
    event Withdrawn(address indexed asset, uint256 amount, address to);

    error NotOwner();
    error NotAgent();
    error IsFrozen();
    error RouterNotAllowed();
    error AssetNotListed();
    error SameAsset();
    error BadPrice(address asset);
    error StalePrice(address asset);
    error SwapFailed();
    error SpentTooMuch();
    error PriceGuard(uint256 got, uint256 minOut);
    error PrincipalTouched(uint256 navUsd, uint256 principalUsd);
    error BadRules();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address owner_,
        address agent_,
        address[] memory routers_,
        address[] memory assetAddrs,
        address[] memory feeds,
        uint32[] memory maxAges,
        uint256 principalUsd_,
        uint16 maxDrawdownBps_,
        uint16 maxSlippageBps_
    ) {
        require(owner_ != address(0), "owner");
        require(assetAddrs.length == feeds.length && feeds.length == maxAges.length, "lengths");
        owner = owner_;
        agent = agent_;
        for (uint256 i; i < routers_.length; i++) routers[routers_[i]] = true;
        for (uint256 i; i < assetAddrs.length; i++) _setAsset(assetAddrs[i], feeds[i], maxAges[i], true);
        _setRules(principalUsd_, maxDrawdownBps_, maxSlippageBps_);
    }

    receive() external payable {}

    /* ---------- prices ---------- */

    /// @notice USD value (18 decimals) of `amount` base units of `asset`, from its Chainlink feed.
    function valueUsd(address asset, uint256 amount) public view returns (uint256) {
        if (amount == 0) return 0;
        Asset memory a = assets[asset];
        if (!a.listed) revert AssetNotListed();
        (uint256 px, uint8 fd) = _price(asset, a);
        // amount / 10^tokenDecimals × px / 10^feedDecimals, in 18 decimals
        return (amount * px * 1e18) / (10 ** (uint256(a.tokenDecimals) + fd));
    }

    /// @notice Base units of `asset` worth `usd` (18 decimals).
    function unitsFor(address asset, uint256 usd) public view returns (uint256) {
        Asset memory a = assets[asset];
        if (!a.listed) revert AssetNotListed();
        (uint256 px, uint8 fd) = _price(asset, a);
        return (usd * (10 ** (uint256(a.tokenDecimals) + fd))) / (px * 1e18);
    }

    /// @notice The vault's value in USD (18 decimals): every listed asset it holds, priced by Chainlink.
    function navUsd() public view returns (uint256 total) {
        for (uint256 i; i < assetList.length; i++) {
            address a = assetList[i];
            if (!assets[a].listed) continue;
            uint256 bal = _balance(a);
            if (bal > 0) total += valueUsd(a, bal);
        }
    }

    /* ---------- the agent's one power ---------- */

    /// @notice Swap `amountIn` of `tokenIn` for `tokenOut` through an allowed router with `data`. The router may take at most
    ///         `amountIn`; whatever comes back is measured on this vault's own balances and judged against Chainlink.
    ///         If the loss breaker has tripped, the vault freezes and nothing is traded.
    function trade(address router, address tokenIn, address tokenOut, uint256 amountIn, bytes calldata data)
        external
        nonReentrant
        returns (uint256 got)
    {
        if (msg.sender != agent) revert NotAgent();
        if (frozen) revert IsFrozen();
        if (!routers[router]) revert RouterNotAllowed();
        if (!assets[tokenIn].listed || !assets[tokenOut].listed) revert AssetNotListed();
        if (tokenIn == tokenOut) revert SameAsset();

        uint256 navBefore = navUsd();
        if (navBefore > highWaterUsd) highWaterUsd = navBefore;
        if (_belowBreaker(navBefore)) {
            frozen = true;
            emit Frozen(navBefore, highWaterUsd);
            return 0;
        }

        uint256 spent;
        (spent, got) = _swap(router, tokenIn, tokenOut, amountIn, data);
        // rule 3, the price guard: at least the oracle's amount for what was spent, minus the slippage allowed
        _guard(tokenIn, tokenOut, spent, got);

        // rule 1, the principal
        uint256 navAfter = navUsd();
        if (navAfter < principalUsd) revert PrincipalTouched(navAfter, principalUsd);

        // rule 2, the loss breaker
        if (navAfter > highWaterUsd) highWaterUsd = navAfter;
        if (_belowBreaker(navAfter)) {
            frozen = true;
            emit Frozen(navAfter, highWaterUsd);
        }
        emit Traded(router, tokenIn, tokenOut, spent, got, navAfter);
    }

    /* ---------- the owner ---------- */

    function withdraw(address asset, uint256 amount, address to) external onlyOwner nonReentrant {
        require(to != address(0), "to");
        // the high-water mark follows money taken out, so a withdrawal never trips the breaker
        if (assets[asset].listed && highWaterUsd > 0) {
            uint256 v;
            try this.valueUsd(asset, amount) returns (uint256 x) { v = x; } catch { v = 0; }
            highWaterUsd = v >= highWaterUsd ? 0 : highWaterUsd - v;
        }
        if (asset == ETH) {
            (bool ok,) = to.call{value: amount}("");
            require(ok, "send");
        } else {
            IERC20(asset).safeTransfer(to, amount);
        }
        emit Withdrawn(asset, amount, to);
    }

    function unfreeze() external onlyOwner {
        frozen = false;
        uint256 nav = navUsd();
        highWaterUsd = nav;
        emit Unfrozen(nav);
    }

    /// @notice The owner's stop: works even when a price feed is stale.
    function freeze() external onlyOwner {
        frozen = true;
        uint256 nav;
        try this.navUsd() returns (uint256 x) { nav = x; } catch { nav = 0; }
        emit Frozen(nav, highWaterUsd);
    }

    function setAgent(address agent_) external onlyOwner {
        agent = agent_;
        emit AgentSet(agent_);
    }

    function setRouter(address router, bool allowed) external onlyOwner {
        routers[router] = allowed;
        emit RouterSet(router, allowed);
    }

    function setAsset(address asset, address feed, uint32 maxAge, bool listed) external onlyOwner {
        _setAsset(asset, feed, maxAge, listed);
    }

    function setRules(uint256 principalUsd_, uint16 maxDrawdownBps_, uint16 maxSlippageBps_) external onlyOwner {
        _setRules(principalUsd_, maxDrawdownBps_, maxSlippageBps_);
    }

    function assetCount() external view returns (uint256) {
        return assetList.length;
    }

    /* ---------- internals ---------- */

    /// @dev The router gets exactly `amountIn` (as ETH value, or an allowance reset to zero right after); what it took and
    ///      what came back are read from this vault's own balances.
    function _swap(address router, address tokenIn, address tokenOut, uint256 amountIn, bytes calldata data)
        internal
        returns (uint256 spent, uint256 got)
    {
        uint256 inBefore = _balance(tokenIn);
        uint256 outBefore = _balance(tokenOut);
        bool ok;
        if (tokenIn == ETH) {
            (ok,) = router.call{value: amountIn}(data);
        } else {
            IERC20(tokenIn).forceApprove(router, amountIn);
            (ok,) = router.call(data);
            IERC20(tokenIn).forceApprove(router, 0);
        }
        if (!ok) revert SwapFailed();
        uint256 inAfter = _balance(tokenIn);
        spent = inBefore > inAfter ? inBefore - inAfter : 0;
        if (spent > amountIn) revert SpentTooMuch();
        uint256 outAfter = _balance(tokenOut);
        got = outAfter > outBefore ? outAfter - outBefore : 0;
    }

    function _guard(address tokenIn, address tokenOut, uint256 spent, uint256 got) internal view {
        uint256 fair = unitsFor(tokenOut, valueUsd(tokenIn, spent));
        uint256 minOut = (fair * (BPS - maxSlippageBps)) / BPS;
        if (got < minOut) revert PriceGuard(got, minOut);
    }

    function _setRules(uint256 p, uint16 dd, uint16 slip) internal {
        if (dd == 0 || dd >= BPS || slip >= 2_000) revert BadRules();
        principalUsd = p;
        maxDrawdownBps = dd;
        maxSlippageBps = slip;
        emit RulesSet(p, dd, slip);
    }

    function _setAsset(address asset, address feed, uint32 maxAge, bool listed) internal {
        require(!listed || (feed != address(0) && maxAge > 0), "feed");
        if (!assets[asset].listed && assets[asset].feed == address(0)) assetList.push(asset);
        uint8 dec = asset == ETH ? 18 : IERC20Metadata(asset).decimals();
        assets[asset] = Asset({feed: feed, maxAge: maxAge, tokenDecimals: dec, listed: listed});
        emit AssetSet(asset, feed, maxAge, listed);
    }

    function _price(address asset, Asset memory a) internal view returns (uint256 px, uint8 fd) {
        (, int256 answer,, uint256 updatedAt,) = IAggregatorV3(a.feed).latestRoundData();
        if (answer <= 0) revert BadPrice(asset);
        if (block.timestamp > updatedAt + a.maxAge) revert StalePrice(asset);
        return (uint256(answer), IAggregatorV3(a.feed).decimals());
    }

    function _balance(address asset) internal view returns (uint256) {
        return asset == ETH ? address(this).balance : IERC20(asset).balanceOf(address(this));
    }

    function _belowBreaker(uint256 nav) internal view returns (bool) {
        return highWaterUsd > 0 && nav * BPS < highWaterUsd * (BPS - maxDrawdownBps);
    }
}

/// @notice Anyone makes their own TroyaRulesVault with their Agent Wallet as the agent. The factory keeps no power over it.
contract TroyaRulesFactory {
    event VaultCreated(address indexed owner, address vault, address agent);
    mapping(address => address[]) public vaultsOf;

    function create(
        address agent,
        address[] calldata routers_,
        address[] calldata assetAddrs,
        address[] calldata feeds,
        uint32[] calldata maxAges,
        uint256 principalUsd,
        uint16 maxDrawdownBps,
        uint16 maxSlippageBps
    ) external returns (address vault) {
        vault = address(new TroyaRulesVault(msg.sender, agent, routers_, assetAddrs, feeds, maxAges, principalUsd, maxDrawdownBps, maxSlippageBps));
        vaultsOf[msg.sender].push(vault);
        emit VaultCreated(msg.sender, vault, agent);
    }

    function count(address owner) external view returns (uint256) {
        return vaultsOf[owner].length;
    }
}
