// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Minimal, SafeTransferLib} from "./interfaces/IERC20Minimal.sol";
import {ClearlineReceiverFactory} from "./ClearlineReceiverFactory.sol";

/// @title ClearlineClearinghouse
/// @notice Partial-margin multilateral clearinghouse with a Cover-1 3-tier default waterfall for HSP agent meshes.
///
/// Design overview:
/// - Each operator wallet posts a reusable 25% Initial Margin bond (a $0.05 bond backs up to $0.20 of net clearing)
///   plus a contribution into the shared Mutualized Default Fund.
/// - Because the clearinghouse only holds 25% margin — NOT the full net obligation — HSP is required to settle the
///   net variation delta at epoch close (leaving the operator's bond intact for the next epoch).
/// - Each (epochId, debtor) receives a deterministic CREATE2 `pay_to` deposit address from ClearlineReceiverFactory
///   so HSP's raw EIP-3009 / Permit2 transfer requires zero calldata hook for trustless attribution.
/// - If a debtor skips HSP settlement past `settlementDeadline`, anyone can trigger `liquidateDefault()` to run the
///   strict 3-tier default waterfall:
///     Tier 1: Slash 100% of Defaulter's Initial Margin bond (and burn their Default Fund shares first) + freeze debtor.
///     Tier 2: Draw remaining shortfall from the Mutualized Default Fund (Cover-1 sized to pay creditors 100%).
///     Tier 3: Exact pro-rata loss allocation ONLY if catastrophic multi-member defaults exceed Tier 1 + Tier 2.
contract ClearlineClearinghouse {
    using SafeTransferLib for address;

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------

    /// @notice 25% Initial Margin requirement: maxNetDebit <= initialMargin * 4.
    uint256 public constant MARGIN_MULTIPLIER = 4;

    /// @notice EIP-712 types for the epoch approval every debtor and creditor must sign before `openEpoch`.
    bytes32 public constant LEG_TYPEHASH = keccak256("Leg(address account,uint256 amount)");
    bytes32 public constant EPOCH_APPROVAL_TYPEHASH = keccak256(
        "EpochApproval(uint256 epochId,bytes32 epochRoot,bytes32 excludedRoot,Leg[] debtors,Leg[] creditors,uint64 settlementDeadline,bool enforceAllowlist)Leg(address account,uint256 amount)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant SECP256K1_HALF_ORDER =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    struct LegInput {
        address account;
        uint256 amount;
    }

    struct DebtorLeg {
        address debtor;
        uint256 amount;
        uint256 paidAmount;
        bool settled;
        bool defaulted;
    }

    struct CreditorLeg {
        address creditor;
        uint256 amount;
        /// @notice Set by settleEpoch: what this creditor may collect (less than `amount` only under Tier 3).
        uint256 allocated;
        /// @notice What has actually been transferred out by claimFor / claimTo.
        uint256 paidOut;
    }

    struct Epoch {
        bytes32 epochRoot;
        bytes32 excludedRoot;
        uint256 totalNetVolume;
        uint256 fundedAmount;
        uint256 uncoveredShortfall;
        uint256 settledDebtorCount;
        uint256 debtorCount;
        uint256 creditorCount;
        uint64 openedAt;
        uint64 settlementDeadline;
        bool settled;
    }

    // -------------------------------------------------------------------------
    // Immutables & Admin
    // -------------------------------------------------------------------------

    address public immutable token;
    ClearlineReceiverFactory public immutable factory;
    address public immutable coordinator;

    // -------------------------------------------------------------------------
    // Member State
    // -------------------------------------------------------------------------

    mapping(address => uint256) public initialMargin;
    mapping(address => uint256) public defaultFundShares;
    mapping(address => uint256) public memberDefaultFundEpoch;
    mapping(address => uint256) public activeNetDebit;
    mapping(address => uint256) public lockedEpochs;
    mapping(address => bool) public frozen;
    mapping(address => uint256) public defaultCount;

    /// @notice Human Decision #2 ("With whom"): operator-approved counterparty allowlist.
    mapping(address => mapping(address => bool)) public counterpartyAllowed;

    uint256 public totalInitialMargin;
    uint256 public totalDefaultFund;
    /// @notice Part of `totalDefaultFund` no member owns (a sole shareholder defaulted and forfeited its shares).
    ///         It still covers future defaults, but no one can withdraw it and new depositors don't buy into it.
    uint256 public reserveDefaultFund;
    /// @notice Allocated but not yet collected creditor payouts, kept apart from margin and the safety fund.
    uint256 public totalClaimable;
    uint256 public totalDefaultFundShares;
    uint256 public defaultFundEpoch = 1;

    // -------------------------------------------------------------------------
    // Epoch State
    // -------------------------------------------------------------------------

    uint256 public nextEpochId = 1;
    uint256 public openEpochCount;
    mapping(uint256 => Epoch) public epochs;
    mapping(uint256 => DebtorLeg[]) internal _epochDebtors;
    mapping(uint256 => CreditorLeg[]) internal _epochCreditors;
    mapping(uint256 => mapping(address => uint256)) internal _debtorIndexPlusOne;
    mapping(uint256 => mapping(address => uint256)) internal _creditorIndexPlusOne;

    // Simple reentrancy guard
    uint256 private _locked = 1;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    event InitialMarginDeposited(address indexed member, uint256 amount, uint256 newBalance);
    event InitialMarginWithdrawn(address indexed member, uint256 amount, uint256 newBalance);
    event DefaultFundDeposited(address indexed member, uint256 amount, uint256 sharesMinted, uint256 totalFund);
    event DefaultFundWithdrawn(address indexed member, uint256 amount, uint256 sharesBurned, uint256 totalFund);
    event CounterpartyUpdated(address indexed member, address indexed counterparty, bool allowed);
    event MemberFrozen(address indexed member, bool byDefault);
    event MemberUnfrozen(address indexed member);

    event EpochOpened(
        uint256 indexed epochId,
        bytes32 indexed epochRoot,
        bytes32 excludedRoot,
        uint256 totalNetVolume,
        uint64 settlementDeadline,
        uint256 maxSingleUncovered,
        bool cover1Satisfied
    );
    event DebtorReceiverAssigned(uint256 indexed epochId, address indexed debtor, uint256 amount, address receiver);
    event DebtorSettledViaHSP(
        uint256 indexed epochId, address indexed debtor, uint256 expectedAmount, uint256 sweptAmount, address receiver
    );
    event DebtorDefaulted(
        uint256 indexed epochId,
        address indexed debtor,
        uint256 owedAmount,
        uint256 partialSwept,
        uint256 tier1MarginSlashed,
        uint256 tier2DefaultFundDrawn,
        uint256 tier3UncoveredShortfall,
        uint256 newDefaultCount
    );
    event CreditorAllocated(uint256 indexed epochId, address indexed creditor, uint256 owedAmount, uint256 allocated);
    event CreditorClaimed(uint256 indexed epochId, address indexed creditor, address indexed recipient, uint256 amount);
    event ExcessRecovered(uint256 indexed epochId, address indexed debtor, uint256 amount);
    event EpochSettled(
        uint256 indexed epochId,
        bytes32 indexed epochRoot,
        uint256 totalNetVolume,
        uint256 totalAllocated,
        uint256 uncoveredShortfall
    );

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------

    error Reentrancy();
    error ZeroAddress();
    error ZeroAmount();
    error OnlyCoordinator();
    error MemberIsFrozen(address member);
    error MemberHasOpenEpochs(address member, uint256 count);
    error DefaultFundLockedWhileEpochsOpen(uint256 openEpochs);
    error InsufficientBalance();
    error InvalidEpoch();
    error EmptyLegs();
    error UnsortedOrDuplicateAccount(address account);
    error ConservationViolated(uint256 totalDebits, uint256 totalCredits);
    error MarginCapExceeded(address debtor, uint256 netDebit, uint256 maxAllowed);
    error Cover1CapExceeded(address debtor, uint256 uncoveredExposure, uint256 availableDefaultFund);
    error CounterpartyNotAllowed(address debtor, address creditor);
    error DeadlineInPast();
    error DebtorNotFound(uint256 epochId, address debtor);
    error DebtorAlreadySettled(uint256 epochId, address debtor);
    error InsufficientHSPDeposit(uint256 expected, uint256 received);
    error DeadlineNotReached(uint64 deadline, uint256 currentTimestamp);
    error EpochNotReady(uint256 settledCount, uint256 totalCount);
    error EpochAlreadySettled(uint256 epochId);
    error SignatureCountMismatch(uint256 expected, uint256 provided);
    error ParticipantSignatureMissing(address account);
    error NothingToClaim(uint256 epochId, address creditor);
    error CreditorNotFound(uint256 epochId, address creditor);
    error DebtorLegNotSettled(uint256 epochId, address debtor);
    error UnexpectedTransferAmount(uint256 expected, uint256 received);
    error TokenHasNoCode(address token);

    // -------------------------------------------------------------------------
    // Modifiers
    // -------------------------------------------------------------------------

    modifier nonReentrant() {
        if (_locked == 2) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier onlyCoordinator() {
        if (msg.sender != coordinator) revert OnlyCoordinator();
        _;
    }

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------

    constructor(address _token, ClearlineReceiverFactory _factory, address _coordinator) {
        if (_token == address(0) || address(_factory) == address(0) || _coordinator == address(0)) {
            revert ZeroAddress();
        }
        // A token address without code would make every transfer silently "succeed".
        if (_token.code.length == 0) revert TokenHasNoCode(_token);
        token = _token;
        factory = _factory;
        coordinator = _coordinator;
    }

    // -------------------------------------------------------------------------
    // Member Collateral & Policy Controls (Human Decisions #1 & #2)
    // -------------------------------------------------------------------------

    /// @notice Post reusable Initial Margin bond (25% rule: $0.05 bond backs up to $0.20 of net clearing).
    function depositInitialMargin(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (frozen[msg.sender]) revert MemberIsFrozen(msg.sender);

        _pullExact(amount);
        initialMargin[msg.sender] += amount;
        totalInitialMargin += amount;

        emit InitialMarginDeposited(msg.sender, amount, initialMargin[msg.sender]);
    }

    /// @notice Withdraw unused Initial Margin bond once no epochs referencing the caller remain open.
    function withdrawInitialMargin(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (lockedEpochs[msg.sender] != 0) revert MemberHasOpenEpochs(msg.sender, lockedEpochs[msg.sender]);
        if (initialMargin[msg.sender] < amount) revert InsufficientBalance();

        initialMargin[msg.sender] -= amount;
        totalInitialMargin -= amount;
        token.safeTransfer(msg.sender, amount);

        emit InitialMarginWithdrawn(msg.sender, amount, initialMargin[msg.sender]);
    }

    /// @notice Contribute to the shared Cover-1 Mutualized Default Fund (O(1) share accounting with wipeout isolation).
    function depositDefaultFund(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (frozen[msg.sender]) revert MemberIsFrozen(msg.sender);

        _pullExact(amount);

        uint256 shares;
        uint256 owned = totalDefaultFund - reserveDefaultFund;
        if (totalDefaultFundShares == 0 || owned == 0) {
            shares = amount;
        } else {
            shares = (amount * totalDefaultFundShares) / owned;
            if (shares == 0) revert ZeroAmount();
        }

        uint256 currentShares = _effectiveDefaultFundShares(msg.sender);
        memberDefaultFundEpoch[msg.sender] = defaultFundEpoch;
        defaultFundShares[msg.sender] = currentShares + shares;
        totalDefaultFundShares += shares;
        totalDefaultFund += amount;

        emit DefaultFundDeposited(msg.sender, amount, shares, totalDefaultFund);
    }

    /// @notice Withdraw a member's pro-rata share of the remaining Mutualized Default Fund once NO epochs are open.
    ///         Global openEpochCount lock prevents mid-epoch Cover-1 pool drain by non-participating members.
    function withdrawDefaultFund(uint256 shares) external nonReentrant {
        if (shares == 0) revert ZeroAmount();
        if (openEpochCount != 0) revert DefaultFundLockedWhileEpochsOpen(openEpochCount);
        if (lockedEpochs[msg.sender] != 0) revert MemberHasOpenEpochs(msg.sender, lockedEpochs[msg.sender]);
        uint256 currentShares = _effectiveDefaultFundShares(msg.sender);
        if (currentShares < shares) revert InsufficientBalance();

        uint256 amountOut = (shares * (totalDefaultFund - reserveDefaultFund)) / totalDefaultFundShares;
        defaultFundShares[msg.sender] = currentShares - shares;
        totalDefaultFundShares -= shares;
        totalDefaultFund -= amountOut;

        if (totalDefaultFund == reserveDefaultFund && totalDefaultFundShares > 0) {
            defaultFundEpoch += 1;
            totalDefaultFundShares = 0;
        }

        if (amountOut > 0) {
            token.safeTransfer(msg.sender, amountOut);
        }

        emit DefaultFundWithdrawn(msg.sender, amountOut, shares, totalDefaultFund);
    }

    function _effectiveDefaultFundShares(address member) internal view returns (uint256) {
        return memberDefaultFundEpoch[member] == defaultFundEpoch ? defaultFundShares[member] : 0;
    }

    /// @notice Human Decision #2 ("With whom"): approve or revoke counterparties an operator's agent may clear with.
    function setCounterpartyAllowed(address counterparty, bool allowed) external {
        if (counterparty == address(0)) revert ZeroAddress();
        counterpartyAllowed[msg.sender][counterparty] = allowed;
        emit CounterpartyUpdated(msg.sender, counterparty, allowed);
    }

    /// @notice Batch-configure approved counterparties for cleaner onboarding.
    function setCounterpartiesAllowed(address[] calldata counterparties, bool allowed) external {
        for (uint256 i = 0; i < counterparties.length; ++i) {
            address cp = counterparties[i];
            if (cp == address(0)) revert ZeroAddress();
            counterpartyAllowed[msg.sender][cp] = allowed;
            emit CounterpartyUpdated(msg.sender, cp, allowed);
        }
    }

    /// @notice Emergency kill-switch allowing an operator to freeze their own clearing participation.
    function freezeSelf() external {
        frozen[msg.sender] = true;
        emit MemberFrozen(msg.sender, false);
    }

    /// @notice Coordinator can reinstate a previously frozen member after remediation (never alters defaultCount).
    function unfreezeMember(address member) external onlyCoordinator {
        frozen[member] = false;
        emit MemberUnfrozen(member);
    }

    // -------------------------------------------------------------------------
    // Epoch Lifecycle: Open -> HSP Sweep (or 3-Tier Default Waterfall) -> Settle
    // -------------------------------------------------------------------------

    /// @notice Commits a canonical netted epoch on-chain, enforces 25% margin caps, conservation of value,
    ///         and counterparty allowlists, and assigns deterministic CREATE2 HSP `pay_to` receivers.
    ///         Every debtor and creditor must have signed this exact epoch (`epochApprovalDigest`), so the
    ///         coordinator cannot charge or credit any wallet without that wallet's own signature.
    /// @param signatures 65-byte (r,s,v) signatures, debtors first then creditors, in leg order.
    function openEpoch(
        bytes32 epochRoot,
        bytes32 excludedRoot,
        LegInput[] calldata debtors,
        LegInput[] calldata creditors,
        uint64 settlementDeadline,
        bool enforceAllowlist,
        bytes[] calldata signatures
    ) external onlyCoordinator nonReentrant returns (uint256 epochId) {
        if (debtors.length == 0 || creditors.length == 0) revert EmptyLegs();
        if (settlementDeadline <= block.timestamp) revert DeadlineInPast();

        _verifyApprovals(
            epochApprovalDigest(nextEpochId, epochRoot, excludedRoot, debtors, creditors, settlementDeadline, enforceAllowlist),
            debtors,
            creditors,
            signatures
        );

        epochId = nextEpochId++;
        openEpochCount += 1;

        (uint256 totalDebits, uint256 maxSingleUncovered) = _registerDebtors(epochId, debtors);
        uint256 totalCredits = _registerCreditors(epochId, debtors, creditors, enforceAllowlist);

        if (totalDebits != totalCredits) revert ConservationViolated(totalDebits, totalCredits);

        epochs[epochId] = Epoch({
            epochRoot: epochRoot,
            excludedRoot: excludedRoot,
            totalNetVolume: totalDebits,
            fundedAmount: 0,
            uncoveredShortfall: 0,
            settledDebtorCount: 0,
            debtorCount: debtors.length,
            creditorCount: creditors.length,
            openedAt: uint64(block.timestamp),
            settlementDeadline: settlementDeadline,
            settled: false
        });

        emit EpochOpened(
            epochId,
            epochRoot,
            excludedRoot,
            totalDebits,
            settlementDeadline,
            maxSingleUncovered,
            totalDefaultFund >= maxSingleUncovered
        );
    }

    /// @notice EIP-712 domain separator (recomputed per call so it stays correct on forks).
    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Clearline"), keccak256("1"), block.chainid, address(this))
        );
    }

    /// @notice The EIP-712 digest each participant signs to approve epoch `epochId` exactly as posted.
    ///         `epochId` must equal `nextEpochId` at opening, so an approval can never be replayed.
    function epochApprovalDigest(
        uint256 epochId,
        bytes32 epochRoot,
        bytes32 excludedRoot,
        LegInput[] calldata debtors,
        LegInput[] calldata creditors,
        uint64 settlementDeadline,
        bool enforceAllowlist
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                EPOCH_APPROVAL_TYPEHASH,
                epochId,
                epochRoot,
                excludedRoot,
                _hashLegs(debtors),
                _hashLegs(creditors),
                settlementDeadline,
                enforceAllowlist
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    function _hashLegs(LegInput[] calldata legs) internal pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](legs.length);
        for (uint256 i = 0; i < legs.length; ++i) {
            hashes[i] = keccak256(abi.encode(LEG_TYPEHASH, legs[i].account, legs[i].amount));
        }
        return keccak256(abi.encodePacked(hashes));
    }

    function _verifyApprovals(
        bytes32 digest,
        LegInput[] calldata debtors,
        LegInput[] calldata creditors,
        bytes[] calldata signatures
    ) internal pure {
        uint256 expected = debtors.length + creditors.length;
        if (signatures.length != expected) revert SignatureCountMismatch(expected, signatures.length);
        for (uint256 i = 0; i < expected; ++i) {
            address account = i < debtors.length ? debtors[i].account : creditors[i - debtors.length].account;
            if (_recover(digest, signatures[i]) != account) revert ParticipantSignatureMissing(account);
        }
    }

    /// @dev Returns address(0) for malformed or malleable (high-s) signatures, which never equals a leg account.
    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > SECP256K1_HALF_ORDER || (v != 27 && v != 28)) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _registerDebtors(uint256 epochId, LegInput[] calldata debtors)
        internal
        returns (uint256 totalDebits, uint256 maxSingleUncovered)
    {
        address prevDebtor;
        for (uint256 i = 0; i < debtors.length; ++i) {
            address d = debtors[i].account;
            uint256 amt = debtors[i].amount;
            if (d == address(0)) revert ZeroAddress();
            if (amt == 0) revert ZeroAmount();
            if (d <= prevDebtor) revert UnsortedOrDuplicateAccount(d);
            prevDebtor = d;

            if (frozen[d]) revert MemberIsFrozen(d);

            uint256 maxAllowed = initialMargin[d] * MARGIN_MULTIPLIER;
            uint256 projectedDebit = activeNetDebit[d] + amt;
            if (projectedDebit > maxAllowed) revert MarginCapExceeded(d, projectedDebit, maxAllowed);

            if (projectedDebit > initialMargin[d]) {
                uint256 uncovered = projectedDebit - initialMargin[d];
                // Post-default Cover-1 auto-throttle: never admit new uncovered exposure above available Default Fund.
                // After a default draws down the fund, new epochs automatically throttle until replenished.
                if (uncovered > totalDefaultFund) {
                    revert Cover1CapExceeded(d, uncovered, totalDefaultFund);
                }
                if (uncovered > maxSingleUncovered) {
                    maxSingleUncovered = uncovered;
                }
            }

            totalDebits += amt;
            activeNetDebit[d] = projectedDebit;
            lockedEpochs[d] += 1;
            _epochDebtors[epochId].push(
                DebtorLeg({debtor: d, amount: amt, paidAmount: 0, settled: false, defaulted: false})
            );
            _debtorIndexPlusOne[epochId][d] = i + 1;

            address receiver = factory.predictReceiver(address(this), epochId, d, token);
            emit DebtorReceiverAssigned(epochId, d, amt, receiver);
        }
    }

    function _registerCreditors(
        uint256 epochId,
        LegInput[] calldata debtors,
        LegInput[] calldata creditors,
        bool enforceAllowlist
    ) internal returns (uint256 totalCredits) {
        address prevCreditor;
        for (uint256 j = 0; j < creditors.length; ++j) {
            address c = creditors[j].account;
            uint256 amt = creditors[j].amount;
            if (c == address(0)) revert ZeroAddress();
            if (amt == 0) revert ZeroAmount();
            if (c <= prevCreditor) revert UnsortedOrDuplicateAccount(c);
            prevCreditor = c;

            // A debtor cannot also be a net creditor in the same epoch.
            if (_debtorIndexPlusOne[epochId][c] != 0) revert UnsortedOrDuplicateAccount(c);

            if (enforceAllowlist) {
                for (uint256 i = 0; i < debtors.length; ++i) {
                    address d = debtors[i].account;
                    if (!counterpartyAllowed[d][c] || !counterpartyAllowed[c][d]) {
                        revert CounterpartyNotAllowed(d, c);
                    }
                }
            }

            totalCredits += amt;
            lockedEpochs[c] += 1;
            _epochCreditors[epochId].push(CreditorLeg({creditor: c, amount: amt, allocated: 0, paidOut: 0}));
            _creditorIndexPlusOne[epochId][c] = j + 1;
        }
    }

    /// @notice Permissionlessly sweeps a debtor's deterministic CREATE2 receiver after HSP Gateway delivers funds.
    ///         Leaves the debtor's reusable Initial Margin bond completely untouched.
    function sweepDebtor(uint256 epochId, address debtor) external nonReentrant returns (uint256 swept) {
        Epoch storage ep = epochs[epochId];
        if (ep.openedAt == 0) revert InvalidEpoch();
        if (ep.settled) revert EpochAlreadySettled(epochId);

        uint256 idxPlusOne = _debtorIndexPlusOne[epochId][debtor];
        if (idxPlusOne == 0) revert DebtorNotFound(epochId, debtor);

        DebtorLeg storage leg = _epochDebtors[epochId][idxPlusOne - 1];
        if (leg.settled) revert DebtorAlreadySettled(epochId, debtor);

        address receiver = factory.predictReceiver(address(this), epochId, debtor, token);
        swept = factory.sweep(epochId, debtor, token);
        if (swept < leg.amount) revert InsufficientHSPDeposit(leg.amount, swept);

        // If debtor overpaid slightly (e.g. HSP FX rate buffer), credit excess safely to their Initial Margin.
        uint256 excess = swept - leg.amount;
        if (excess > 0) {
            initialMargin[debtor] += excess;
            totalInitialMargin += excess;
        }

        leg.paidAmount = leg.amount;
        leg.settled = true;
        activeNetDebit[debtor] -= leg.amount;
        ep.fundedAmount += leg.amount;
        ep.settledDebtorCount += 1;

        emit DebtorSettledViaHSP(epochId, debtor, leg.amount, swept, receiver);
    }

    /// @notice Permissionlessly executes the strict 3-tier default waterfall if a debtor misses `settlementDeadline`:
    ///         Tier 1: Slash 100% of Defaulter's Initial Margin bond (+ burn their Default Fund shares first) & freeze.
    ///         Tier 2: Draw remaining deficit from the Mutualized Default Fund (Cover-1 pool).
    ///         Tier 3: Record any residual >Cover-1 deficit as `uncoveredShortfall` for exact pro-rata creditor allocation.
    function liquidateDefault(uint256 epochId, address debtor) external nonReentrant {
        Epoch storage ep = epochs[epochId];
        if (ep.openedAt == 0) revert InvalidEpoch();
        if (ep.settled) revert EpochAlreadySettled(epochId);
        if (block.timestamp <= ep.settlementDeadline) {
            revert DeadlineNotReached(ep.settlementDeadline, block.timestamp);
        }

        uint256 idxPlusOne = _debtorIndexPlusOne[epochId][debtor];
        if (idxPlusOne == 0) revert DebtorNotFound(epochId, debtor);

        DebtorLeg storage leg = _epochDebtors[epochId][idxPlusOne - 1];
        if (leg.settled) revert DebtorAlreadySettled(epochId, debtor);

        // Sweep any partial deposit sitting in the debtor's CREATE2 receiver first.
        uint256 partialSwept = factory.sweep(epochId, debtor, token);
        if (partialSwept >= leg.amount) {
            // Debtor actually paid in full right before liquidation; honor as settled without slashing!
            uint256 excess = partialSwept - leg.amount;
            if (excess > 0) {
                initialMargin[debtor] += excess;
                totalInitialMargin += excess;
            }
            leg.paidAmount = leg.amount;
            leg.settled = true;
            activeNetDebit[debtor] -= leg.amount;
            ep.fundedAmount += leg.amount;
            ep.settledDebtorCount += 1;
            emit DebtorSettledViaHSP(
                epochId, debtor, leg.amount, partialSwept, factory.predictReceiver(address(this), epochId, debtor, token)
            );
            return;
        }

        _executeDefault(ep, leg, epochId, debtor, partialSwept);
    }

    struct WaterfallResult {
        uint256 owed;
        uint256 partialSwept;
        uint256 tier1Slash;
        uint256 tier2Draw;
        uint256 tier3Uncovered;
    }

    function _executeDefault(
        Epoch storage ep,
        DebtorLeg storage leg,
        uint256 epochId,
        address debtor,
        uint256 partialSwept
    ) private {
        WaterfallResult memory wf = _applyWaterfall(debtor, leg.amount, partialSwept);

        uint256 recovered = wf.partialSwept + wf.tier1Slash + wf.tier2Draw;
        leg.paidAmount = recovered;
        leg.settled = true;
        leg.defaulted = true;
        activeNetDebit[debtor] -= wf.owed;
        ep.fundedAmount += recovered;
        ep.uncoveredShortfall += wf.tier3Uncovered;
        ep.settledDebtorCount += 1;

        emit DebtorDefaulted(
            epochId,
            debtor,
            wf.owed,
            wf.partialSwept,
            wf.tier1Slash,
            wf.tier2Draw,
            wf.tier3Uncovered,
            defaultCount[debtor]
        );
    }

    function _applyWaterfall(address debtor, uint256 owed, uint256 partialSwept)
        private
        returns (WaterfallResult memory wf)
    {
        wf.owed = owed;
        wf.partialSwept = partialSwept;
        uint256 shortfall = owed - partialSwept;

        // Tier 1: Slash Defaulter's Initial Margin bond and extinguish their claim on the Default Fund first.
        uint256 memberMargin = initialMargin[debtor];
        uint256 tier1Slash = shortfall < memberMargin ? shortfall : memberMargin;
        if (tier1Slash > 0) {
            initialMargin[debtor] = memberMargin - tier1Slash;
            totalInitialMargin -= tier1Slash;
        }
        wf.tier1Slash = tier1Slash;

        // Defaulter forfeits their Default Fund shares so they cannot withdraw from the mutualized pool they stressed.
        uint256 defaulterShares = _effectiveDefaultFundShares(debtor);
        if (defaulterShares > 0) {
            defaultFundShares[debtor] = 0;
            totalDefaultFundShares -= defaulterShares;
        }

        frozen[debtor] = true;
        defaultCount[debtor] += 1;
        emit MemberFrozen(debtor, true);

        uint256 remainingAfterTier1 = shortfall - tier1Slash;

        // Tier 2: Draw remaining deficit from the Cover-1 Mutualized Default Fund.
        uint256 tier2Draw = remainingAfterTier1 < totalDefaultFund ? remainingAfterTier1 : totalDefaultFund;
        if (tier2Draw > 0) {
            // Unowned reserve absorbs losses before members' shares.
            reserveDefaultFund -= tier2Draw < reserveDefaultFund ? tier2Draw : reserveDefaultFund;
            totalDefaultFund -= tier2Draw;
            if (totalDefaultFund == reserveDefaultFund) {
                // Wipeout isolation: old shares cannot dilute future fresh depositors.
                defaultFundEpoch += 1;
                totalDefaultFundShares = 0;
            }
        }
        wf.tier2Draw = tier2Draw;

        // If the defaulter held the last shares, nobody owns what is left: lock it as reserve.
        if (totalDefaultFundShares == 0) {
            reserveDefaultFund = totalDefaultFund;
        }

        // Tier 3: Catastrophic >Cover-1 residual deficit allocated pro-rata across creditors at settleEpoch().
        wf.tier3Uncovered = remainingAfterTier1 - tier2Draw;
    }

    /// @notice Permissionlessly distributes net payouts to all creditors once every debtor leg is settled or liquidated.
    function settleEpoch(uint256 epochId) external nonReentrant {
        Epoch storage ep = epochs[epochId];
        if (ep.openedAt == 0) revert InvalidEpoch();
        if (ep.settled) revert EpochAlreadySettled(epochId);
        if (ep.settledDebtorCount != ep.debtorCount) {
            revert EpochNotReady(ep.settledDebtorCount, ep.debtorCount);
        }

        ep.settled = true;
        openEpochCount -= 1;

        // Unlock all debtors.
        DebtorLeg[] storage debtors = _epochDebtors[epochId];
        for (uint256 i = 0; i < debtors.length; ++i) {
            lockedEpochs[debtors[i].debtor] -= 1;
        }

        // Allocate every creditor's payout and unlock them. No token transfers here, so one creditor whose
        // transfer would fail can never block settlement; each collects via claimFor / claimTo.
        CreditorLeg[] storage creditors = _epochCreditors[epochId];
        uint256 totalAllocated;
        bool fullPayout = (ep.uncoveredShortfall == 0);

        for (uint256 j = 0; j < creditors.length; ++j) {
            CreditorLeg storage cLeg = creditors[j];
            lockedEpochs[cLeg.creditor] -= 1;

            uint256 allocated = fullPayout ? cLeg.amount : (cLeg.amount * ep.fundedAmount) / ep.totalNetVolume;
            cLeg.allocated = allocated;
            totalAllocated += allocated;
            emit CreditorAllocated(epochId, cLeg.creditor, cLeg.amount, allocated);
        }
        totalClaimable += totalAllocated;

        // Tier 3 pro-rata rounding dust never goes to a creditor above its claim: it joins the safety fund,
        // as unowned reserve if no shares remain.
        if (ep.fundedAmount > totalAllocated) {
            uint256 dust = ep.fundedAmount - totalAllocated;
            totalDefaultFund += dust;
            if (totalDefaultFundShares == 0) reserveDefaultFund += dust;
        }

        emit EpochSettled(epochId, ep.epochRoot, ep.totalNetVolume, totalAllocated, ep.uncoveredShortfall);
    }

    /// @notice Permissionless: pays `creditor` its outstanding allocation for `epochId`. Funds only ever go to the
    ///         recorded creditor, so anyone (e.g. the settlement runner) can pay the gas.
    function claimFor(uint256 epochId, address creditor) external nonReentrant returns (uint256 amount) {
        amount = _claim(epochId, creditor, creditor);
    }

    /// @notice The creditor collects to another address (e.g. if its own address cannot receive the token).
    function claimTo(uint256 epochId, address recipient) external nonReentrant returns (uint256 amount) {
        if (recipient == address(0)) revert ZeroAddress();
        amount = _claim(epochId, msg.sender, recipient);
    }

    function _claim(uint256 epochId, address creditor, address recipient) internal returns (uint256 amount) {
        uint256 idxPlusOne = _creditorIndexPlusOne[epochId][creditor];
        if (idxPlusOne == 0) revert CreditorNotFound(epochId, creditor);
        CreditorLeg storage cLeg = _epochCreditors[epochId][idxPlusOne - 1];
        amount = cLeg.allocated - cLeg.paidOut;
        if (amount == 0) revert NothingToClaim(epochId, creditor);

        cLeg.paidOut = cLeg.allocated;
        totalClaimable -= amount;
        token.safeTransfer(recipient, amount);
        emit CreditorClaimed(epochId, creditor, recipient, amount);
    }

    /// @notice Permissionless: returns tokens sent to a debtor's receiver after its leg was settled or liquidated
    ///         (a duplicate or late HSP payment) to that debtor. Funds only ever go to the recorded debtor.
    function recoverExcess(uint256 epochId, address debtor) external nonReentrant returns (uint256 recovered) {
        uint256 idxPlusOne = _debtorIndexPlusOne[epochId][debtor];
        if (idxPlusOne == 0) revert DebtorNotFound(epochId, debtor);
        if (!_epochDebtors[epochId][idxPlusOne - 1].settled) revert DebtorLegNotSettled(epochId, debtor);

        recovered = factory.sweep(epochId, debtor, token);
        if (recovered == 0) revert ZeroAmount();
        token.safeTransfer(debtor, recovered);
        emit ExcessRecovered(epochId, debtor, recovered);
    }

    /// @dev Pulls exactly `amount` from msg.sender; refuses fee-on-transfer or otherwise short transfers.
    function _pullExact(uint256 amount) internal {
        uint256 before = IERC20Minimal(token).balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20Minimal(token).balanceOf(address(this)) - before;
        if (received != amount) revert UnexpectedTransferAmount(amount, received);
    }

    // -------------------------------------------------------------------------
    // View Helpers (for Judge Console, Payment Agents & On-Chain Verification)
    // -------------------------------------------------------------------------

    function predictDebtorReceiver(uint256 epochId, address debtor) external view returns (address) {
        return factory.predictReceiver(address(this), epochId, debtor, token);
    }

    function maxNetDebitOf(address member) external view returns (uint256) {
        if (frozen[member]) return 0;
        uint256 marginCap = initialMargin[member] * MARGIN_MULTIPLIER;
        uint256 cover1Cap = initialMargin[member] + totalDefaultFund;
        uint256 effectiveCap = marginCap < cover1Cap ? marginCap : cover1Cap;
        return effectiveCap > activeNetDebit[member] ? effectiveCap - activeNetDebit[member] : 0;
    }

    function defaultFundBalanceOf(address member) external view returns (uint256) {
        if (totalDefaultFundShares == 0) return 0;
        return (_effectiveDefaultFundShares(member) * (totalDefaultFund - reserveDefaultFund)) / totalDefaultFundShares;
    }

    function getEpochDebtors(uint256 epochId) external view returns (DebtorLeg[] memory) {
        return _epochDebtors[epochId];
    }

    function getEpochCreditors(uint256 epochId) external view returns (CreditorLeg[] memory) {
        return _epochCreditors[epochId];
    }
}
