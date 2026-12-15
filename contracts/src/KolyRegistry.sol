// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {KolyAdmin} from "./KolyAdmin.sol";

/// @title KolyRegistry
/// @notice On-chain directory of x402 skill endpoints for the Koly marketplace on Elysium.
/// @dev The registry never receives or holds funds and makes no external calls. Buyers pay `payTo` directly over
///      x402; the registry only records who sells what and where payment should go.
///
///      Stored per listing: seller, payTo, active and suspended flags, `metadataHash` (keccak256 of the exact
///      off-chain JSON document served for the listing), creation and last-update timestamps.
///      Emitted only (not stored): the endpoint URL and the metadata URI. Indexers rebuild the latest URL and URI
///      from the most recent `ListingRegistered` / `ListingUpdated` event of each listing.
///
///      Rules:
///      - Listing ids start at 1 and increase by one per registration. Ids are never reused or deleted.
///      - A suspended listing is never active. Suspension is set by the guardian and lifted by the owner only.
///        Lifting a suspension leaves the listing inactive; the seller decides whether to reactivate.
///      - Pausing blocks `register` and `reactivate` only. Sellers can always update, deactivate and transfer.
///      - Transfers are two-step (offer by the current seller, accept by the new seller) and are blocked while
///        the listing is suspended. A transfer keeps `payTo`; the new seller should call `update` afterwards.
contract KolyRegistry is KolyAdmin {
    /// @notice Maximum endpoint URL length, in bytes.
    uint256 public constant MAX_URL_LENGTH = 512;
    /// @notice Maximum metadata URI length, in bytes.
    uint256 public constant MAX_METADATA_URI_LENGTH = 512;
    /// @notice Maximum suspension reason length, in bytes.
    uint256 public constant MAX_REASON_LENGTH = 256;
    /// @dev Required URL scheme prefix (exactly 8 bytes).
    bytes8 private constant HTTPS_PREFIX = "https://";

    /// @notice A listing as stored on-chain (3 storage slots).
    struct Listing {
        address seller; // slot 0
        uint64 createdAt; // slot 0
        bool active; // slot 0
        bool suspended; // slot 0
        address payTo; // slot 1
        uint64 updatedAt; // slot 1
        bytes32 metadataHash; // slot 2
    }

    /// @notice Number of listings ever registered; also the id of the most recent listing.
    uint256 public listingCount;

    mapping(uint256 id => Listing) private _listings;

    /// @notice Pending transfer recipient per listing (address(0) when none).
    mapping(uint256 id => address) public pendingSellerOf;

    // ----------------------------------------------------------------------------------------------------------
    // Events
    // ----------------------------------------------------------------------------------------------------------

    /// @notice A new listing was registered. The listing starts active.
    event ListingRegistered(
        uint256 indexed id,
        address indexed seller,
        address indexed payTo,
        string url,
        string metadataURI,
        bytes32 metadataHash
    );
    /// @notice The seller replaced the listing's URL, metadata and payTo.
    event ListingUpdated(
        uint256 indexed id,
        address indexed seller,
        address indexed payTo,
        string url,
        string metadataURI,
        bytes32 metadataHash
    );
    /// @notice The seller deactivated the listing.
    event ListingDeactivated(uint256 indexed id, address indexed seller);
    /// @notice The seller reactivated the listing.
    event ListingReactivated(uint256 indexed id, address indexed seller);
    /// @notice The seller offered the listing to `to`. Replaces any earlier offer.
    event ListingTransferOffered(uint256 indexed id, address indexed from, address indexed to);
    /// @notice The seller withdrew the pending offer to `to`.
    event ListingTransferCancelled(uint256 indexed id, address indexed from, address indexed to);
    /// @notice `to` accepted the offer and is now the seller.
    event ListingTransferred(uint256 indexed id, address indexed from, address indexed to);
    /// @notice The guardian suspended the listing. `reason` is a short human-readable note.
    event ListingSuspended(uint256 indexed id, address indexed guardian, string reason);
    /// @notice The owner lifted the suspension. The listing stays inactive until the seller reactivates it.
    event ListingSuspensionLifted(uint256 indexed id, address indexed owner);

    // ----------------------------------------------------------------------------------------------------------
    // Errors
    // ----------------------------------------------------------------------------------------------------------

    error ListingNotFound(uint256 id);
    error NotSeller(uint256 id, address caller);
    error NotPendingSeller(uint256 id, address caller);
    error EmptyUrl();
    error UrlTooLong(uint256 length);
    error UrlNotHttps();
    error MetadataUriTooLong(uint256 length);
    error ReasonTooLong(uint256 length);
    error InvalidCharacter(uint256 index);
    error ZeroPayTo();
    error InvalidNewSeller(address newSeller);
    error NoPendingTransfer(uint256 id);
    error ListingAlreadyActive(uint256 id);
    error ListingNotActive(uint256 id);
    error ListingIsSuspended(uint256 id);
    error ListingNotSuspended(uint256 id);

    // ----------------------------------------------------------------------------------------------------------
    // Modifiers
    // ----------------------------------------------------------------------------------------------------------

    modifier onlySeller(uint256 id) {
        _checkSeller(id);
        _;
    }

    modifier exists(uint256 id) {
        _checkExists(id);
        _;
    }

    /// @param initialOwner Owner (Ownable2Step).
    /// @param initialGuardian Guardian (may be zero).
    constructor(address initialOwner, address initialGuardian) KolyAdmin(initialOwner, initialGuardian) {}

    // ----------------------------------------------------------------------------------------------------------
    // Seller functions
    // ----------------------------------------------------------------------------------------------------------

    /// @notice Register a new x402 endpoint. The caller becomes the seller. Blocked while paused.
    /// @param url Endpoint URL: `https://`, printable ASCII without spaces, 1..MAX_URL_LENGTH bytes.
    /// @param metadataURI Where the listing metadata JSON is served: printable ASCII without spaces,
    ///        0..MAX_METADATA_URI_LENGTH bytes (may be empty).
    /// @param metadataHash keccak256 of the exact metadata JSON bytes (not checked on-chain).
    /// @param payTo Address that receives x402 payments for this listing (non-zero).
    /// @return id The new listing id.
    function register(string calldata url, string calldata metadataURI, bytes32 metadataHash, address payTo)
        external
        whenNotPaused
        returns (uint256 id)
    {
        _validate(url, metadataURI, payTo);
        id = ++listingCount;
        uint64 nowTs = uint64(block.timestamp);
        _listings[id] = Listing({
            seller: msg.sender,
            createdAt: nowTs,
            active: true,
            suspended: false,
            payTo: payTo,
            updatedAt: nowTs,
            metadataHash: metadataHash
        });
        emit ListingRegistered(id, msg.sender, payTo, url, metadataURI, metadataHash);
    }

    /// @notice Replace the listing's URL, metadata URI, metadata hash and payTo. Works while paused or suspended
    ///         (a suspended seller can fix the listing; suspension itself is unchanged).
    function update(uint256 id, string calldata url, string calldata metadataURI, bytes32 metadataHash, address payTo)
        external
        onlySeller(id)
    {
        _validate(url, metadataURI, payTo);
        Listing storage l = _listings[id];
        l.payTo = payTo;
        l.metadataHash = metadataHash;
        l.updatedAt = uint64(block.timestamp);
        emit ListingUpdated(id, msg.sender, payTo, url, metadataURI, metadataHash);
    }

    /// @notice Deactivate an active listing. Works while paused.
    function deactivate(uint256 id) external onlySeller(id) {
        Listing storage l = _listings[id];
        if (!l.active) revert ListingNotActive(id);
        l.active = false;
        l.updatedAt = uint64(block.timestamp);
        emit ListingDeactivated(id, msg.sender);
    }

    /// @notice Reactivate an inactive listing. Blocked while paused and while the listing is suspended.
    function reactivate(uint256 id) external whenNotPaused onlySeller(id) {
        Listing storage l = _listings[id];
        if (l.suspended) revert ListingIsSuspended(id);
        if (l.active) revert ListingAlreadyActive(id);
        l.active = true;
        l.updatedAt = uint64(block.timestamp);
        emit ListingReactivated(id, msg.sender);
    }

    /// @notice Offer the listing to `newSeller` (step 1 of 2). Replaces any earlier offer.
    ///         Blocked while the listing is suspended.
    function offerTransfer(uint256 id, address newSeller) external onlySeller(id) {
        if (newSeller == address(0) || newSeller == msg.sender) revert InvalidNewSeller(newSeller);
        if (_listings[id].suspended) revert ListingIsSuspended(id);
        pendingSellerOf[id] = newSeller;
        emit ListingTransferOffered(id, msg.sender, newSeller);
    }

    /// @notice Withdraw the pending transfer offer.
    function cancelTransfer(uint256 id) external onlySeller(id) {
        address pending = pendingSellerOf[id];
        if (pending == address(0)) revert NoPendingTransfer(id);
        delete pendingSellerOf[id];
        emit ListingTransferCancelled(id, msg.sender, pending);
    }

    /// @notice Accept a pending transfer (step 2 of 2). The caller becomes the seller; payTo, metadata and status
    ///         are unchanged. Blocked while the listing is suspended.
    function acceptTransfer(uint256 id) external exists(id) {
        if (pendingSellerOf[id] != msg.sender) revert NotPendingSeller(id, msg.sender);
        Listing storage l = _listings[id];
        if (l.suspended) revert ListingIsSuspended(id);
        address previous = l.seller;
        l.seller = msg.sender;
        l.updatedAt = uint64(block.timestamp);
        delete pendingSellerOf[id];
        emit ListingTransferred(id, previous, msg.sender);
    }

    // ----------------------------------------------------------------------------------------------------------
    // Moderation
    // ----------------------------------------------------------------------------------------------------------

    /// @notice Guardian suspends a listing (for example a phishing endpoint). The listing becomes inactive and
    ///         cannot be reactivated or transferred until the owner lifts the suspension.
    function suspend(uint256 id, string calldata reason) external onlyGuardian exists(id) {
        if (bytes(reason).length > MAX_REASON_LENGTH) revert ReasonTooLong(bytes(reason).length);
        Listing storage l = _listings[id];
        if (l.suspended) revert ListingIsSuspended(id);
        l.suspended = true;
        l.active = false;
        l.updatedAt = uint64(block.timestamp);
        emit ListingSuspended(id, msg.sender, reason);
    }

    /// @notice Owner lifts a suspension. The listing stays inactive; the seller may reactivate it.
    function liftSuspension(uint256 id) external onlyOwner exists(id) {
        Listing storage l = _listings[id];
        if (!l.suspended) revert ListingNotSuspended(id);
        l.suspended = false;
        l.updatedAt = uint64(block.timestamp);
        emit ListingSuspensionLifted(id, msg.sender);
    }

    // ----------------------------------------------------------------------------------------------------------
    // Views
    // ----------------------------------------------------------------------------------------------------------

    /// @notice Full stored record of a listing. Reverts for unknown ids.
    function getListing(uint256 id) external view exists(id) returns (Listing memory) {
        return _listings[id];
    }

    /// @notice True if the listing exists, is active and is not suspended.
    function isActive(uint256 id) external view returns (bool) {
        Listing storage l = _listings[id];
        return l.active && !l.suspended;
    }

    /// @notice Current seller of a listing. Reverts for unknown ids.
    function sellerOf(uint256 id) external view exists(id) returns (address) {
        return _listings[id].seller;
    }

    /// @notice Current payTo of a listing. Reverts for unknown ids.
    function payToOf(uint256 id) external view exists(id) returns (address) {
        return _listings[id].payTo;
    }

    // ----------------------------------------------------------------------------------------------------------
    // Internal
    // ----------------------------------------------------------------------------------------------------------

    function _checkExists(uint256 id) private view {
        if (_listings[id].seller == address(0)) revert ListingNotFound(id);
    }

    function _checkSeller(uint256 id) private view {
        address seller = _listings[id].seller;
        if (seller == address(0)) revert ListingNotFound(id);
        if (seller != msg.sender) revert NotSeller(id, msg.sender);
    }

    function _validate(string calldata url, string calldata metadataURI, address payTo) private pure {
        bytes calldata u = bytes(url);
        uint256 ulen = u.length;
        if (ulen == 0) revert EmptyUrl();
        if (ulen > MAX_URL_LENGTH) revert UrlTooLong(ulen);
        // "https://" followed by at least one character.
        if (ulen <= 8 || bytes8(u[0:8]) != HTTPS_PREFIX) revert UrlNotHttps();
        _requirePrintable(u);

        bytes calldata m = bytes(metadataURI);
        if (m.length > MAX_METADATA_URI_LENGTH) revert MetadataUriTooLong(m.length);
        _requirePrintable(m);

        if (payTo == address(0)) revert ZeroPayTo();
    }

    /// @dev Only visible ASCII (0x21..0x7E): no spaces, control characters or non-ASCII bytes. This keeps URLs
    ///      unambiguous for clients and rules out homoglyph and invisible-character tricks.
    ///      Read-only assembly over calldata (no memory writes); `bad` is the first offending index.
    function _requirePrintable(bytes calldata s) private pure {
        uint256 bad = type(uint256).max;
        assembly ("memory-safe") {
            let start := s.offset
            let end := add(start, s.length)
            for { let p := start } lt(p, end) { p := add(p, 1) } {
                let c := byte(0, calldataload(p))
                if or(lt(c, 0x21), gt(c, 0x7e)) {
                    bad := sub(p, start)
                    break
                }
            }
        }
        if (bad != type(uint256).max) revert InvalidCharacter(bad);
    }
}
