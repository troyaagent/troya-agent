// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

interface IPonsFeeEscrowV3 {
    function balanceOf(address recipient) external view returns (uint256);
    function balanceOfToken(address recipient, address token) external view returns (uint256);
    function claim() external returns (uint256);
    function claimToken(address token) external returns (uint256);
}

/// @dev The Pons v3 buyback vault: a coin launched with buyback on spends part of its creator fees buying itself back, and
/// the coins bought are locked here, vesting to the coin's creator-fee recipient over five years.
interface IPonsBuybackVault {
    function releaseBurnCreator(address token) external returns (uint256 released, uint256 burned);
    function releasable(address token) external view returns (uint256);
    function totalLocked(address token) external view returns (uint256);
}

interface IERC20MinV3 {
    function balanceOf(address account) external view returns (uint256);
}

/// @title Troya fee splitter (Pons v3, with burn)
/// @notice The Pons v3 creator-fee recipient of one coin launched through Troya. ETH fees are split two ways: `troyaBps` of
/// them to the Troya treasury and the rest to the creator. When the coin was launched with Pons buyback on (Troya's
/// "buyback & burn"), Pons spends part of the creator fees buying the coin back and locks the coins it buys, vesting to
/// this splitter. This splitter can only ever burn them: {releaseAndBurn} has the vault send each vested part straight to
/// 0x…dEaD, and a bought-back coin that reaches the splitter any other way can only be burned by {burnCoin}, never split.
/// The creator, the share and the vault are fixed when the splitter is created; nobody, Troya included, can change them,
/// move the creator's part, or point the coin's fees anywhere else: this contract has no function for that.
/// @dev Deployed as an EIP-1167 clone by {TroyaFeeSplitterFactoryV3} at a CREATE2 address known before the coin is launched.
contract TroyaFeeSplitterV3 is ReentrancyGuard {
    address public constant BURN = 0x000000000000000000000000000000000000dEaD;

    /// @notice The factory that created this splitter; it names the Pons fee escrow, the buyback vault and the treasury.
    TroyaFeeSplitterFactoryV3 public factory;
    /// @notice The wallet that launched the coin. It receives every ETH fee that is not Troya's share.
    address public creator;
    /// @notice Troya's share of every ETH amount collected, in basis points of that amount.
    uint16 public troyaBps;

    /// @notice Amounts a recipient refused to receive (a contract without a way to accept ETH or tokens), kept for them here.
    /// token address(0) is ETH.
    mapping(address token => mapping(address account => uint256)) public owed;
    /// @notice The total of `owed` per token, never counted again in a split.
    mapping(address token => uint256) public totalOwed;

    event Split(address indexed token, uint256 toCreator, uint256 toTroya, address treasury);
    event Owed(address indexed token, address indexed account, uint256 amount);
    event OwedWithdrawn(address indexed token, address indexed account, address to, uint256 amount);
    /// @notice Bought-back coins released from the Pons vault and burned (`burned` went to 0x…dEaD).
    event BuybackBurned(address indexed token, uint256 released, uint256 burned);
    /// @notice A bought-back coin that reached this splitter outside the vault's burn path, burned.
    event CoinBurned(address indexed token, uint256 amount);

    error AlreadyInitialized();
    error NothingOwed();
    error TransferFailed();
    error NotABuybackCoin();

    constructor() {
        // the implementation itself can never be initialized; only its clones are
        factory = TroyaFeeSplitterFactoryV3(address(1));
    }

    /// @dev Called once by the factory in the same transaction that creates the clone.
    function initialize(address creator_, uint16 troyaBps_) external {
        if (address(factory) != address(0)) revert AlreadyInitialized();
        factory = TroyaFeeSplitterFactoryV3(msg.sender);
        creator = creator_;
        troyaBps = troyaBps_;
    }

    receive() external payable {}

    /// @notice Pulls this splitter's fees from the Pons v3 escrow and splits them. Anyone may call it; the split is the same
    /// whoever does. A bought-back coin in `tokens` is burned, never split.
    /// @param tokens ERC-20 tokens to claim from the Pons escrow as well (ETH is always claimed and split).
    function collect(address[] calldata tokens) external nonReentrant {
        IPonsFeeEscrowV3 escrow = IPonsFeeEscrowV3(factory.escrow());
        if (escrow.balanceOf(address(this)) > 0) escrow.claim();
        _split(address(0));
        for (uint256 i; i < tokens.length; ++i) {
            address t = tokens[i];
            if (t == address(0)) continue;
            if (escrow.balanceOfToken(address(this), t) > 0) escrow.claimToken(t);
            if (_isBuybackCoin(t)) _burnHeld(t);
            else _split(t);
        }
    }

    /// @notice Splits whatever ETH or `token` already sits in this splitter, without touching Pons. A bought-back coin is
    /// burned instead.
    function split(address token) external nonReentrant {
        if (token != address(0) && _isBuybackCoin(token)) _burnHeld(token);
        else _split(token);
    }

    /// @notice Burns the coin's bought-back supply as it unlocks: releases what has vested in the Pons buyback vault for
    /// `token`, and the vault sends the creator's part straight to 0x…dEaD (Pons may keep its own share of a release, which
    /// it credits to its own recipient). Nothing reaches the creator, Troya or the caller. Anyone may call it; it only does
    /// something for a coin whose vest names this splitter.
    function releaseAndBurn(address token) external nonReentrant returns (uint256 released, uint256 burned) {
        (released, burned) = IPonsBuybackVault(factory.buybackVault()).releaseBurnCreator(token);
        emit BuybackBurned(token, released, burned);
    }

    /// @notice Burns any of a bought-back coin that reached this splitter outside {releaseAndBurn} (for example a vest that
    /// matured in full and was released by someone else into the escrow). Anyone may call it. Only for a coin Pons has
    /// locked buybacks of: fees in other tokens are never burned.
    function burnCoin(address token) external nonReentrant returns (uint256 amount) {
        if (!_isBuybackCoin(token)) revert NotABuybackCoin();
        IPonsFeeEscrowV3 escrow = IPonsFeeEscrowV3(factory.escrow());
        if (escrow.balanceOfToken(address(this), token) > 0) escrow.claimToken(token);
        amount = _burnHeld(token);
    }

    /// @notice What {releaseAndBurn} would release for `token` right now.
    function burnable(address token) external view returns (uint256) {
        return IPonsBuybackVault(factory.buybackVault()).releasable(token);
    }

    /// @notice Sends an amount kept for `msg.sender` (see `owed`) to an address that can receive it.
    function withdrawOwed(address token, address to) external nonReentrant {
        uint256 amount = owed[token][msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[token][msg.sender] = 0;
        totalOwed[token] -= amount;
        if (!_send(token, to, amount)) revert TransferFailed();
        emit OwedWithdrawn(token, msg.sender, to, amount);
    }

    /// @dev A coin Pons has bought back and locked in its vault: the only ERC-20s this splitter burns.
    function _isBuybackCoin(address token) internal view returns (bool) {
        return IPonsBuybackVault(factory.buybackVault()).totalLocked(token) > 0;
    }

    function _burnHeld(address token) internal returns (uint256 amount) {
        amount = IERC20MinV3(token).balanceOf(address(this)) - totalOwed[token];
        if (amount == 0) return 0;
        if (!_send(token, BURN, amount)) revert TransferFailed();
        emit CoinBurned(token, amount);
    }

    function _split(address token) internal {
        uint256 held = token == address(0) ? address(this).balance : IERC20MinV3(token).balanceOf(address(this));
        uint256 amount = held - totalOwed[token];
        if (amount == 0) return;
        uint256 toTroya = (amount * troyaBps) / 10_000;
        uint256 toCreator = amount - toTroya;
        address treasury = factory.treasury();
        _pay(token, treasury, toTroya);
        _pay(token, creator, toCreator);
        emit Split(token, toCreator, toTroya, treasury);
    }

    function _pay(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (!_send(token, to, amount)) {
            owed[token][to] += amount;
            totalOwed[token] += amount;
            emit Owed(token, to, amount);
        }
    }

    function _send(address token, address to, uint256 amount) internal returns (bool ok) {
        if (token == address(0)) {
            (ok,) = to.call{value: amount}("");
            return ok;
        }
        bytes memory ret;
        (ok, ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer(address,uint256)
        ok = ok && (ret.length == 0 || abi.decode(ret, (bool)));
        if (ok && ret.length == 0 && token.code.length == 0) ok = false;
    }
}

/// @title Troya fee splitter factory (Pons v3, with burn)
/// @notice Creates one {TroyaFeeSplitterV3} per coin at an address that can be worked out before the coin is launched, so it
/// can be set as the coin's Pons v3 creator-fee recipient at launch. The owner can only change where Troya's own share goes.
contract TroyaFeeSplitterFactoryV3 is Ownable2Step {
    /// @notice Troya's share can never be set above 20% of a creator's fees.
    uint16 public constant MAX_TROYA_BPS = 2_000;

    /// @notice The splitter code every clone runs.
    address public immutable implementation;
    /// @notice The Pons v3 fee escrow on Robinhood Chain.
    address public immutable escrow;
    /// @notice The Pons v3 buyback vault on Robinhood Chain.
    address public immutable buybackVault;
    /// @notice Where Troya's share goes.
    address public treasury;

    event SplitterCreated(address indexed splitter, address indexed creator, uint16 troyaBps, bytes32 salt);
    event TreasuryUpdated(address indexed treasury);

    error ZeroAddress();
    error ShareTooHigh();

    constructor(address escrow_, address buybackVault_, address treasury_, address owner_) Ownable(owner_) {
        if (escrow_ == address(0) || buybackVault_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        escrow = escrow_;
        buybackVault = buybackVault_;
        treasury = treasury_;
        implementation = address(new TroyaFeeSplitterV3());
        emit TreasuryUpdated(treasury_);
    }

    /// @notice The address the splitter for (`creator`, `troyaBps`, `salt`) has, or will have once created.
    function predict(address creator, uint16 troyaBps, bytes32 salt) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, _salt(creator, troyaBps, salt), address(this));
    }

    /// @notice Creates the splitter for (`creator`, `troyaBps`, `salt`), or returns it if it already exists. Anyone may call it.
    function deploy(address creator, uint16 troyaBps, bytes32 salt) public returns (address splitter) {
        if (creator == address(0)) revert ZeroAddress();
        if (troyaBps > MAX_TROYA_BPS) revert ShareTooHigh();
        splitter = predict(creator, troyaBps, salt);
        if (splitter.code.length > 0) return splitter;
        splitter = Clones.cloneDeterministic(implementation, _salt(creator, troyaBps, salt));
        TroyaFeeSplitterV3(payable(splitter)).initialize(creator, troyaBps);
        emit SplitterCreated(splitter, creator, troyaBps, salt);
    }

    /// @notice Creates the splitter if needed, then collects and splits its fees.
    function deployAndCollect(address creator, uint16 troyaBps, bytes32 salt, address[] calldata tokens) external returns (address splitter) {
        splitter = deploy(creator, troyaBps, salt);
        TroyaFeeSplitterV3(payable(splitter)).collect(tokens);
    }

    /// @notice Creates the splitter if needed, then burns what has unlocked of the coin's buyback.
    function deployAndBurn(address creator, uint16 troyaBps, bytes32 salt, address token)
        external
        returns (address splitter, uint256 released, uint256 burned)
    {
        splitter = deploy(creator, troyaBps, salt);
        (released, burned) = TroyaFeeSplitterV3(payable(splitter)).releaseAndBurn(token);
    }

    /// @notice Changes where Troya's share goes from now on. It never touches a creator's share.
    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasuryUpdated(treasury_);
    }

    function _salt(address creator, uint16 troyaBps, bytes32 salt) internal pure returns (bytes32) {
        return keccak256(abi.encode(creator, troyaBps, salt));
    }
}
