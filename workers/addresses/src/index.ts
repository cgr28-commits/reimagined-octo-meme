import { ADDRESS_CONFIRMATION_REASON, addressHasIrishPostcode, AUTOMATIC_LINK_EXCEPTION_ENDS, OUTSIDE_SERVICE_AREA_MESSAGE, OUTSIDE_SERVICE_AREA_REASON, QUOTE_LINK_CONFIRMATION_MESSAGE } from "../shared/ireland-service-area";
import { serviceAreaEvidence } from "./service-area-evidence";
import { normalizeQuoteAcquisitionSource, quoteAcquisitionSourceLabel } from "../shared/quote-acquisition-source";
import { handleOwnerPictureCards } from "./whatsapp-picture-card-settings";
import { handleOwnerFareExplanation } from "./fare-explanation";
import { handleOwnerBelfastDublinOffer, isOwnerBelfastDublinOfferPath } from "./belfast-dublin-offer";
import { handleJourneyStopsQuote, handleOwnerJourneyStops, isJourneyStopsQuotePath, isOwnerJourneyStopsPath } from "./journey-stops";
import { handleOwnerPriceOffer } from "./price-offer";
import { PREVIEW_WRITE_BLOCKED_CODE, PREVIEW_WRITE_BLOCKED_MESSAGE, previewWriteReachedLive } from "../shared/preview-write-guard";
import { handleOwnerWhatsAppCentre, isWhatsAppCentrePath } from "./whatsapp-message-centre";
import { handleOwnerSaveOurDetails, processDueSaveOurDetails } from "./save-our-details";
import { logFlightyFlightEvents } from "./flighty-calendar";
// Must stay first: disables all outbound requests on the dashboard staging build only.
import { runSiteWatch } from "./site-watch";
import { processDueTapWifiInvites } from "./tap-wifi-invite";
import { sendGuestWifiEmailViaCentre, sendGuestWifiTestEmail } from "./tap-wifi-email-send";
import { GUEST_WIFI_EMAIL_TYPE } from "../shared/tap-wifi-email";
import { getTrackingJob as getTrackingJobForTapWifi } from "./tracking-store";
import { getPaidBookingRecord as getPaidBookingRecordForTapWifi } from "./paid-booking-store";
import { isAnyCityCentreFareOn } from "../shared/city-centre-fare";
import { normalizeDerryCorridor } from "../shared/corridor-fares";
import {
  handleQuoteFormRequest,
  handleQuoteFormSetup,
  isQuoteFormPath,
  isQuoteFormSetupPath,
} from "./whatsapp-quote-form-endpoint";
import { overnightTooSoonBody } from "../shared/owner-quiet-hours";
import { STAGING_SANDBOX, recentBlockedOutbound } from "./staging-sandbox";
import { handleDriverAccountsRequest, type D1Like } from "./driver-accounts";
// Aliased: this file already has its own (older) handleDriverJobsRequest for the assigned-driver "My Jobs" list.
import { handleDriverJobsRequest as handleDriverPortalStage2Request, raiseUrgentReportEscalation, runDriverJobsMaintenance } from "./driver-jobs";
import { buildDriverJobsDeps } from "./driver-jobs-wiring";
import { refreshWatchedRefunds } from "./refund-status";
import { handleUnsuccessfulPickupRequest, isUnsuccessfulPickupPath, purgeExpiredIncidents, refreshIncidentRefunds } from "./unsuccessful-pickups";
import { buildUnsuccessfulPickupDeps } from "./unsuccessful-pickups-wiring";
import { handleStagingTestBooking } from "./staging-test-booking";
import { handleOwnerPushRequest } from "./owner-push";
import { checkBookingAssignment, londonTodayYmd, upcomingBookingsForDriver } from "./driver-upcoming-bookings";
import { handleBookingJobSendQuote } from "./booking-job-quote-handlers";
import {
  loadJobForOwnerRequestToken,
  ownerRequestPreview,
  ownerRequestPriceUrl,
} from "./owner-request-link";
import { indexEmptyRunCheckout, indexEmptyRunRequest, retryEmptyRunSourceActions } from "./empty-run-dependents";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, markSmartJourneyOfferShown, shownTransferGbp, SJ_OFFER_GONE_MESSAGE, type SjCheckoutDecision } from "./smart-journey-offers";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { attachCheckout, attachCheckoutChecked, checkoutReservationStatus, expiredPageFromStripeEvent, releaseCheckout, releaseStrictUnpaidCheckout, releaseExpiredCheckout, reservedUntilForPage, reserveForCheckout, RESERVATION_TAKEN_MESSAGE, withHoldRoadTimes } from "./booking-reservations-wiring";
import { replaceableCheckoutReferences, supersedeEarlierCheckouts } from "./supersede-checkout";
import { processFlightWatch } from "./flight-watch-handlers";
import {
  configureStripe,
  createStripeCheckoutSession,
  retrieveStripeCheckoutSession,
  shouldUseStripeHold,
  stripeModeFromKey,
  cleanSecretValue,
  verifyStripeWebhook,
  isStripeCheckoutId,
  expireStripeCheckoutSession,
} from "../shared/stripe-payments";
import {
  noteShortNoticeHoldAuthorised,
  releaseShortNoticeHold,
  startShortNoticeCardHold,
  sweepShortNoticeCardHolds,
  SHORT_NOTICE_HOLD_KIND,
  SHORT_NOTICE_CARD_REQUIRED_MESSAGE,
  requiredShortNoticeHoldMatches,
  recoverStrictHoldSetupPointer,
} from "./short-notice-card-hold";
import { captureCheckoutHold, getCheckoutHoldState, checkoutHoldConfirmedUnpaid } from "./stripe-holds";
import { earlierPersonalPaymentSafelyClosed } from "./strict-personal-quote-history";
import { REQUIRE_NEW_SHORT_NOTICE_CARD } from "./strict-short-notice-admission";
import { paymentProviderStatus, stripeActiveFor } from "./payment-provider";
import {
  firstPickupAtForBooking,
  lastPickupAtForBooking,
  processDueStripeHolds,
  recordStripeHoldIfAny,
} from "./stripe-holds";
import { handleWhatsAppTemplates, isWhatsAppTemplatesPath } from "./whatsapp-templates";
import {runPaymentOperation, PaymentOperationBusy, paymentOperationHash} from "./payment-operation";
import { isBookingFunnelEvent } from "../shared/booking-funnel";
import { recordBookingFunnelEvent, sendBookingStartedAlert } from "./booking-funnel";
import { allowSavedQuoteRequest } from "./saved-quote-handlers";
import { quoteOptionalMeetGreet } from "../shared/meet-greet";
import { parseHeardAbout } from "../shared/heard-about";
import { handlePrivateGpsTest } from "./private-gps-test";
import { handlePaidBookingAdsDiagnostic } from "./paid-booking-ads-diagnostic";
import { handleAdsOfflineFeed, handleOwnerAdsFeed } from "./google-ads-offline-feed";
import { handleAdsSpendReport, handleOwnerAdsSpend } from "./google-ads-spend";
import { processUnfinishedPayments } from "./unfinished-payment";
import { handleVoiceBooking, handleVoiceBookingLink } from "./voice-booking";
import { handleVoiceQuote, handleVoiceQuoteForm, handleVoiceSendLink } from "./voice-quote";
import { handleVoiceWebsiteLink } from "./voice-website-link";
import { handleVoiceCallEnded, processVoiceFollowUps } from "./voice-followup";
import { handleVoiceInbound } from "./voice-inbound";
import { handleVoiceProvisionalBooking } from "./voice-provisional";
import { handleVoiceMessage } from "./voice-message";
import { handleVoiceAddressSearch } from "./voice-address";
import { handleOwnerVoiceCalls } from "./voice-call-log-store";
import { voiceAuthDenied } from "./voice-auth";
export { ConsentLedger } from "./consent-ledger";
import { handleOwnerSendMeetGreetEmail, handleMeetGreetUpgrade, confirmMeetGreetWebhook, recoverMeetGreetEmails } from "./meet-greet-upgrade-handlers";
export { MeetGreetCoordinator } from "./meet-greet-upgrade-handlers";
import { processDueJourneyReminders } from "./journey-reminder-handlers";
import {
  isValidCapacityPassengerCount,
  isValidCapacitySuitcaseCount,
  isValidPublicPassengerCount,
  isValidPublicSuitcaseCount,
  publicPassengerLimitMessage,
  publicSuitcaseLimitMessage,
} from "../shared/passenger-limits";
import {
  getPaymentBookingBlockers,
  parseChildSeatNotesInput,
  parseChildSeatsInput,
} from "../shared/paid-booking-gate";
import {
  formatAdsAttributionForOwner,
  sanitizeAdsAttribution,
} from "../shared/ads-attribution";
import {
  mergeSavedQuoteAttributionForPayment,
  parseMeasurementConsent,
} from "../shared/saved-quote-ads-attribution";
import {
  createSerializedQuoteLeadMarkerStore,
  runQuoteLeadNotification,
  sanitizeQuoteLeadAutomaticPrice,
  type QuoteLeadDetails,
  type QuoteLeadKind,
  type QuoteLeadMarkerStore,
} from "../shared/quote-lead";
import { isQuoteTransactionId, parseGbpAmount } from "../shared/quote-session";
import {
  bookingRequestQuoteTxnKey,
  existingRequestReferenceForQuote,
  validateUnpaidBookingRequest,
} from "../shared/booking-request-validation";
import {
  corsHeaders,
  geocodeAddress,
  isPlacesQuotaError,
  resolveGooglePlaceDetails,
  reverseGeocodeGoogle,
  rankAddressSuggestions,
  searchGoogleAddressSuggestions,
  takeLastAddressSuggestionTrace,
} from "../shared/google-places";
import {
  extractNorthernIrelandPostcode,
  isAllowedAutocompleteLabel,
  isPureFullNorthernIrelandPostcodeQuery,
} from "../shared/address-validation";
import { matchServedAirportSuggestions, servedAirportFromPlaceId } from "../shared/served-airports";
import {
  resolveGetAddressDetails,
  searchGetAddress,
  shouldUseGetAddress,
} from "../shared/getaddress";
import {
  isIdealPostcodesPlaceId,
  resolveIdealPostcodesDetails,
  searchIdealPostcodes,
  shouldUseIdealPostcodes,
} from "../shared/ideal-postcodes";
import {
  formatBookingReference,
  STARTING_BOOKING_REF,
} from "../shared/booking-reference";
import {
  buildOwnerPaymentAttemptEmail,
  buildOwnerPaymentUnsuccessfulEmail,
  formatPaidAmount,
  type PaidBookingDetails,
} from "../shared/booking-notifications";
import {
  CASH_AGREEMENT_REQUIRED_MESSAGE,
  PAYMENT_METHOD_DEPOSIT_CASH,
  PAYMENT_METHOD_FULL_ONLINE,
  calculateDepositCashQuote,
  snapshotDepositCash,
  type DepositCashSnapshot,
} from "../shared/deposit-cash";
import {
  CARD_BALANCE_AGREEMENT_REQUIRED_MESSAGE,
  PAYMENT_METHOD_DEPOSIT_CARD_BALANCE,
  calculateCardBalanceQuote,
  isCardBalanceDateEligible,
} from "../shared/deposit-card-balance";
import {
  getAirportPickupFlightNumberBlockers,
  lookupFlight,
  FLIGHT_DATA_LOOKUPS_ENABLED,
  type TripDirection,
} from "../shared/flight-lookup";
import {
  buildCheckoutReference,
  createSumUpHostedCheckout,
  earlierPaymentPage,
  getSumUpCheckout,
  isSumUpCheckoutPaid,
} from "../shared/sumup-checkout";
import {
  getGoogleAccessToken,
  logBookingsToGoogleCalendar,
  parseServiceAccountJson,
  type TourBookingEvent,
  type TransferBookingEvent,
} from "./google-calendar";
import {
  createBookingJobFromSubmission,
  handleBookingJobAssignDriverRequest,
  handleBookingJobMarkPaidRequest,
  handleBookingJobsListRequest,
  handleDriverAcceptConfirmRequest,
  handleDriverAcceptLookupRequest,
} from "./booking-job-handlers";
import { bookingJobStoreConfigured, getBookingJob, listAllBookingJobs } from "./booking-job-store";
import {
  handleCustomerLocationRequest,
  handleCustomerSharingRequest,
  handleDriverJobsRequest,
  handleDriverLocationRequest,
  handleDriverLocationHistoryRequest,
  handleDriverSharingRequest,
  handleDriverStatusRequest,
  handlePublicTrackRequest,
  parseTrackSubRoute,
  parseTrackTokenFromPath,
} from "./tracking-handlers";
import {
  handleEnsureTrackingRequest,
  handleJourneyEvidenceRequest,
  handleJourneySessionRequest,
  handleJourneyTransitionRequest,
  handleTrackingDiagnosticRequest,
  isEnsureTrackingPath,
  isJourneyDiagnosticPath,
  isJourneyEvidencePath,
  isJourneySessionPath,
  isJourneyTransitionPath,
} from "./journey-handlers";
import {
  confirmJourneyTipWebhook,
  handlePublicTipRequest,
} from "./journey-tip-handlers";
import { handleTapPublicRequest } from "./tap-handlers";
import {
  handleOwnerProfileGetRequest,
  handleOwnerProfileSaveRequest,
  isOwnerProfilePath,
} from "./owner-profile-handlers";
import {
  createShortNoticeRequest,
  sendShortNoticeRequestReceivedEmail,
  handleOwnerApproveShortNotice,
  handleOwnerDeclineShortNotice,
  handleOwnerGetBookingSettings,
  handleOwnerListShortNotice,
  handleOwnerListArchivedShortNotice,
  handleOwnerOfferAlternativeTime,
  handleOwnerRemoveFromDashboard,
  handleOwnerRestoreToDashboard,
  handleOwnerResendAlternativeEmail,
  handleOwnerResendPaymentEmail,
  handleOwnerSaveBookingSettings,
  handleOwnerWithdrawAlternativeOffer,
  handlePublicAcceptAlternativeTime,
  handlePublicDeclineAlternativeTime,
  handlePublicGetBookingNotice,
  isOwnerBookingSettingsPath,
  isOwnerShortNoticePath,
  isPublicBookingNoticePath,
  isPublicShortNoticePath,
  markShortNoticePaid,
  publicAlternativeOfferSummary,
  publicShortNoticeSummary,
  processExpiredShortNoticeResponseWindows,
  runShortNoticeDeadline,
  resolveShortNoticeForPayment,
  resolveShortNoticeSiteOrigin,
  evaluateOwnerNoAvailabilityFromStore,
  shouldForceShortNotice,
} from "./short-notice-handlers";
import {
  shouldRunHourlyScheduledJobs,
  shouldRunShortNoticeExpiryCron,
  SHORT_NOTICE_EXPIRY_CRON,
} from "./scheduled-cron";
import {
  OWNER_NO_AVAILABILITY_CODE,
  OWNER_NO_AVAILABILITY_MESSAGE,
  OwnerNoAvailabilityError,
  TOO_SOON_BOOKING_CODE,
  tooSoonRequestBody,
} from "../shared/booking-notice";
import { formatLondonClockTime } from "../shared/uk-time";
import {
  customerSmartAvailabilityPreviewRequested,
  enforceCustomerSmartAvailabilityGate,
  handleOwnerEmptyLegsPreview,
  handleOwnerEvaluateSmartOps,
  handleOwnerGetSmartOps,
  handleOwnerSaveSmartOps,
  handleOwnerSmartOpsCalendar,
  isOwnerSmartOpsPath,
} from "./smart-ops-handlers";
import {
  configureShortNoticeDecisionCoordinator,
  getShortNoticeByAcceptToken,
  getShortNoticeByReference,
  getShortNoticeByToken,
  listOpenShortNoticeBookings,
  saveShortNoticeBooking,
  scheduleShortNoticeDeadline,
  ShortNoticeRevisionUnavailable,
  ShortNoticeRevisionConflict,
} from "./short-notice-store";
import {
  handleCreateA2aQuoteRequest,
  handleOwnerApproveA2aQuote,
  handleOwnerListA2aQuotes,
  handleOwnerResendA2aPaymentEmail,
  handleOwnerUpdateA2aQuoteJourney,
  handlePublicA2aQuote,
  resolveA2aQuoteForPayment,
} from "./a2a-quote-handlers";
import {
  getA2aQuoteByToken,
  saveA2aQuoteRequest,
} from "./a2a-quote-store";
import { completeApprovedQuoteFlights } from "../shared/approved-quote-flights";
import {
  handleOwnerCreatePersonalQuote,
  handleOwnerDeactivatePersonalQuote,
  handleOwnerListPersonalQuotes,
  handlePublicPersonalQuoteByToken,
  handlePublicValidatePersonalQuote,
  isOwnerPersonalQuotesPath,
  isPublicPersonalQuoteTokenPath,
  isPublicPersonalQuoteValidatePath,
  resolvePersonalQuoteForPayment,
} from "./personal-quote-handlers";
import {
  isPersonalQuoteReservationActive,
  isValidPersonalQuotePassengerCount,
  normalizePersonalQuoteCode,
  personalQuoteCustomerError,
  PERSONAL_QUOTE_PASSENGER_LIMIT_ERROR,
} from "../shared/personal-quote";
import {
  bindPersonalQuoteReservationCheckout,
  clearPersonalQuoteReservation,
  getPersonalQuoteByCode,
  getPersonalQuoteReservation,
  tryAcquirePersonalQuoteReservation,
} from "./personal-quote-store";
import { BUSINESS_WEBSITE, canonicalizeBookingConfirmedRedirectUrl } from "../shared/business-email";
import {
  handleReviewRequestSendRequest,
  isReviewRequestSendPath,
  processDueReviewRequests,
} from "./review-request-handlers";
import { handleReopenJobRequest, isReopenJobPath } from "./reopen-job-handlers";
import {
  handleCorrectDriverPaidRequest,
  handleOwnerDriverPaymentsSummaryRequest,
  handleRecordDriverPaidRequest,
  isOwnerDriverPaymentsCorrectPath,
  isOwnerDriverPaymentsPath,
  isOwnerDriverPaymentsRecordPath,
} from "./driver-pay-handlers";
import { processDueTrackingAvailableReminders } from "./tracking-reminder-handlers";
import { processDueAirportPickupReminders } from "./airport-pickup-reminder-handlers";
import {
  handleCreateSavedQuote,
  handleGetSavedQuote,
  isSavedQuotesCreatePath,
  isSavedQuotesLookupPath,
  processSavedQuoteReminders,
  resolveSavedQuoteForPayment,
  markSavedQuoteBookedFromPayment,
  buildAuthoritativeSavedQuotePricing,
} from "./saved-quote-handlers";
import {
  evaluateSavedQuoteAccess,
  normalizeSavedQuoteToken,
  toSavedQuotePublicSummary,
} from "../shared/saved-quote";
import { savedQuoteScheduleChanged } from "../shared/booking-amendment";
import {
  getSavedQuoteByToken,
  markSavedQuoteExpiredIfNeeded,
} from "./saved-quote-store";
import {
  markQuoteSessionBookedInStore,
  quoteSessionStoreConfigured,
  upsertQuoteSession,
} from "./quote-session-store";
import { processDailyQuoteReport } from "./daily-quote-report";
import {
  handleCustomerAmendLookup,
  handleCustomerAmendSchedule,
  handleCustomerAmendPay,
  handleCustomerAmendReturn,
  handleCustomerAmendAbandon,
  isPaidBookingAmendLookupPath,
  isPaidBookingAmendSchedulePath,
  isPaidBookingAmendPayPath,
  isPaidBookingAmendReturnPath,
  isPaidBookingAmendAbandonPath,
} from "./booking-amendment-handlers";
import { handleDriverUpdateBookingRequest } from "./driver-booking-handlers";
import {
  handleDriverAssignRequest,
  handleDriverDeassignRequest,
  handleDriverAssignmentResponseRequest,
  handleDriverRosterRequest,
} from "./driver-assignment-handlers";
import { handleDriverPortalExchangeRequest,
  handleDriverPortalRememberKeyRequest,
  handleDriverPortalSignOutRequest, handleOwnerRevokeDriverAppSessionsRequest } from "./driver-portal-handlers";
import {
  handleDriverVehicleGetRequest,
  handleDriverVehicleProfilesRequest,
  handleDriverVehicleSaveRequest,
} from "./driver-vehicle-handlers";
import {
  handleRefundDiagnosticsRequest,
  PAID_ANOTHER_WAY_PATH,
  handlePaidAnotherWayRequest,
  REFUND_STATUS_PATH,
  handleRefundStatusRequest,
  handleRefundRequest,
  isRefundDiagnosticsPath,
  processBookingRefundOrCancel,
} from "./refund-handlers";
import {
  handleAdFraudAdminSummaryRequest,
  handleAdFraudAdminVisitorRequest,
  handleAdFraudIngestRequest,
  isAdFraudAdminSummaryPath,
  isAdFraudAdminVisitorPath,
  isAdFraudIngestPath,
  runAdFraudRetentionCleanup,
} from "./ad-fraud-handlers";
export { RefundCoordinator } from "./refund-coordinator";
export { ShortNoticeDecisionCoordinator } from "./short-notice-decision-coordinator";
// Smart Journey Stage 2a: booking reservations ledger (unused by bookings until Stage 2c).
export { BookingReservations } from "./booking-reservations-do";
// Social Media Centre Stage 2: owner-only drafts. Off unless SOCIAL_CENTRE_ENABLED = "1"; cannot publish.
export { SocialCentre } from "./social-centre-do";
// Google review sequence (owner brief, 19 Dec 2026): sequence records, click tokens and stop lists.
// Inert until the owner switches the sequence on in the dashboard; today's single request is unchanged.
export { ReviewSequences } from "./review-sequence-do";
import { processDueReviewStages, recordBookingReviewNotice, refreshReviewSequenceStatuses, retryQueuedBookingReviewNotices, runReviewDailyTasks } from "./review-sequence";
import { handleReviewSequenceRequest, isReviewSequencePath } from "./review-sequence-routes";
import { handleSocialCentreRoute, isSocialCentrePath } from "./social-centre";
import { runSocialConnectionWatch, SOCIAL_WATCH_CRON } from "./social-connection-watch";
import { setShortNoticeDeadlineRunner } from "./short-notice-decision-coordinator";
import {
  alertOwnerApprovalRequest,
  verifyOwnerApprovalToken,
} from "./owner-approval-alert";
import { buildQuoteInterestPushNotice, notifyOwnerPush } from "./owner-push";
export { QuoteLeadCoordinator } from "./quote-lead-coordinator";
// Bespoke (manually priced) Event / Business Class quotes — isolated module, see bespoke-quote-handlers.ts.
export { BespokeQuoteCoordinator } from "./bespoke-quote-coordinator";
export { EmailLedger } from "./email-ledger-do";
export { EmailIndex } from "./email-index-do";
import { EmailIndex } from "./email-index-do";
import { emailCentreEnabled, routeToEmailCentre, handleEmailCentreOwnerRoute, handleResendEmailEvents, runEmailCentreSweep } from "./email-centre";
import { emailCentreDeps } from "./email-centre-wiring";
import { afterInboundWebhook } from "./inbound-acknowledgement";
// Email Centre background work runs ONLY from the index's alarm, which exists only while an
// email is due. The 5-minute cron does not touch the Email Centre (no scans, no KV).
EmailIndex.sweepRunner = (env, opts) => runEmailCentreSweep(env as never, emailCentreDeps(env as never), opts);
import { handleOrphanBespokePayment } from "./bespoke-payment";
import {
  handleBespokeDeliveryWebhook,
  handleBespokeQuoteRoute,
  isBespokeDeliveryWebhookPath,
  isBespokeQuotePath,
  runBespokeExpirySweep,
} from "./bespoke-quote-handlers";
import { handleBelfastEventsRoute, isBelfastEventsPath } from "./belfast-events-handlers";
import { handleEventToursRoute, isEventToursPath } from "./event-tours-handlers";
import { handleEventsAutomationRoute, isEventsAutomationPath, runEventsAutomationTick } from "./events-automation";
export { WhatsAppReplyRunner } from "./whatsapp-reply-runner";
import {
  coordinatorClaim,
  coordinatorPeek,
  coordinatorRelease,
} from "./quote-lead-coordinator";
import {
  handleRefundTestCheckoutRequest,
  handleRefundTestListRequest,
  handleRefundTestRefundRequest,
  handleRefundTestEnsureTrackingRequest,
  isRefundTestCheckoutPath,
  isRefundTestListPath,
  isRefundTestRefundPath,
  isRefundTestEnsureTrackingPath,
} from "./refund-test-handlers";
import {
  handleAmendmentTestListRequest,
  handleAmendmentTestSeedRequest,
  isAmendmentTestListPath,
  isAmendmentTestSeedPath,
} from "./amendment-test-handlers";
import {
  handleFinalizeCheckoutRequest,
  handlePaidBookingCashCollectedRequest,
  handlePaidBookingResendRequest,
  handlePaidBookingsFinancialSummaryRequest,
  handlePaidBookingsListRequest,
  handlePendingCheckoutsListRequest,
  isFinalizeCheckoutPath,
  isPaidBookingCashCollectedPath,
  isPaidBookingEditPath,
  isPaidBookingResendPath,
  isPaidBookingsFinancialSummaryPath,
  isPaidBookingsListPath,
  isPaidBookingUpdatedConfirmationPath,
  isPendingCheckoutsListPath,
} from "./paid-booking-handlers";
import {
  handlePaidBookingEditRequest,
  handlePaidBookingSendUpdatedConfirmationRequest,
} from "./paid-booking-edit-handlers";
import {
  extractCheckoutIdFromRequest,
  finalizePaidCheckout,
  resolveBookingForCheckout,
} from "./finalize-paid-checkout";
import {
  handleReconcileSumUpTransactionsRequest,
  isReconcileSumUpTransactionsPath,
} from "./reconcile-sumup-transaction";
import { retryRecentPaidBookingAdsConversions } from "./paid-booking-ads-conversion";
import {
  getPendingCheckout,
  pendingCheckoutStoreConfigured,
  patchPendingCheckout,
  savePendingCheckout,
} from "./pending-checkout-store";
import { recoverPaidButUnfinalizedCheckouts } from "./recover-paid-checkouts";
import {
  sendEmail,
  trySendEmail,
  trySendOwnerOperationalEmail,
  type EmailPayload,
} from "./worker-email";
import {
  handleMarketingOptInRequest,
  handleMarketingUnsubscribeRequest,
  handleOwnerMarketingSend,
  handleOwnerMarketingSubscribers,
  maybeRecordMarketingFromPayload,
} from "./marketing-handlers";
import {
  handleCustomerBookings,
  handleCustomerLoginRequest,
  handleCustomerLoginVerify,
  handleCustomerLogout,
} from "./customer-account-handlers";
import { backfillCustomerBookingIndex } from "./customer-account-backfill";
import { handleGoogleReviewSummary, refreshGoogleReviewSummary } from "./google-reviews";
import { enqueueQuoteContactFollowUp, processQuoteContactFollowUps } from "./quote-contact-followup";
import {
  confirmCardBalanceWebhook,
  handleCardBalancePay,
  handleCardBalanceReturn,
  processCardBalanceQueue,
} from "./card-balance";
import {
  handleOwnerEmailCustomer,
  handleOwnerEmailCustomerDraft,
  handleOwnerInboxArchive,
  handleOwnerInboxList,
  handleOwnerInboxReply,
  handleOwnerInboxSetup,
  handleOwnerInboxThread,
  handleResendInboundWebhook,
} from "./owner-inbox-handlers";
import {
  handleTestDriverDetailEmails,
  isTestDriverDetailEmailsPath,
} from "./test-email-handlers";
import { CONTACT_VCARD } from "../shared/contact-vcard";
import {
  handleQuoteStatsRequest,
  recordQuoteLeadDeduped,
  recordQuoteLeadSent,
} from "./quote-stats";
import { handleQuoteAvailabilityRequest, handleQuoteCalculateRequest } from "./quote-handlers";
import {
  handleOwnerCreateQuickQuote,
  handlePublicQuickQuoteLookup,
  handlePublicQuickQuoteReschedule,
  parseQuickQuoteSchedule,
  quickQuoteScheduleChanged,
  refreshQuickQuoteSpecialPrice,
} from "./quick-quote-handlers";
import {
  handleWhatsAppConnect,
  handleWhatsAppStatus,
  processWhatsAppChatEmails,
  processWhatsAppFollowUps,
  ownerReplyToWhatsAppChat,
  resumeWhatsAppAssistant,
  isWhatsAppAssistantPaused,
  handleWhatsAppWebhook,
  isWhatsAppConnectPath,
  isWhatsAppStatusPath,
  isWhatsAppWebhookPath,
} from "./whatsapp-handlers";
import {
  getQuickQuote,
  markQuickQuoteCheckout,
  markQuickQuotePaid,
  saveQuickQuote,
} from "./quick-quote-store";
import {
  formatQuickQuoteAmount,
  quickQuoteTripLabel,
  normalizeQuickQuoteId,
  parseQuickQuoteVehicleChoice,
  quickQuoteAmountsEqual,
  quickQuoteCalculatedAmount,
  quickQuoteCheckoutStandardWebsiteAmount,
  quickQuoteMaxPassengersForVehicle,
  isApprovedQuickQuoteStoredFare,
  isQuickQuoteExpired,
  resolveQuickQuoteCheckoutAmount,
  toQuickQuotePublicSummary,
  type QuickQuoteRecord,
} from "../shared/quick-quote";
import {
  composeFareWithExpressDropOff,
  parseCustomerExpressDropOffSelected,
  resolveExpressDropOff,
  toExpressDropOffPersistedFields,
} from "../shared/express-drop-off";
import { businessClassPassengerLimitError } from "../shared/business-class-capacity";
import { isExecutiveVehicle } from "../shared/executive-vehicle";
import { quoteLegacyAirportAccessCharges } from "../shared/legacy-airport-access";
import { MEET_GREET_PRICING_ON_TOP, parseTerminalAccessChoices, quoteAirportAccessCharges } from "../shared/meet-greet";
import {
  formatHoursUntilPickupLabel,
  isWithinMinimumBookingNotice,
} from "../shared/booking-notice";
import {
  availabilityResourceForVehicle,
  EXECUTIVE_RESOURCE_UNAVAILABLE_MESSAGE,
  MINIBUS_RESOURCE_UNAVAILABLE_MESSAGE,
} from "../shared/availability-resource";
import { applyOwnerMorningStart, getBookingSettings } from "./booking-settings-store";
import { AVAILABILITY_UNKNOWN_BODY, AvailabilityUnknownError, paymentStore } from "./availability-known";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { postcodeFareHasPence } from "../shared/postcode-pricing";
import {
  handleGetReturnOffer,
  handleManualReturnOfferSend,
  isManualReturnOfferSendPath,
  isReturnOfferLookupPath,
  processDueReturnOffers,
  resolveReturnOfferForPayment,
} from "./return-offer-handlers";
import { promoFieldsFromFareBreakdown } from "../shared/website-promo-pricing";
import { handlePromoRequest, isPromoPath } from "./promo-handlers";
import { handleChristmasVideoRequest, isChristmasVideoPath } from "./christmas-video-stats";
import { savedQuotePricingFor } from "./owner-pricing-store";
import { promoDb, runPromoRetention } from "./promo-store";
import { runPromotionalOfferRetention } from "./promotional-offer-store";
import {
  bookingOfferFields,
  checkOfferForPayment,
  endedOfferReply,
  freeOfferFromClosedPage,
  handleOwnerPromotionalOffer,
  holdOfferForPayment,
  isOwnerPromotionalOfferPath,
  keepOfferForPayment,
  letOfferGo,
  type OfferCheckout,
} from "./promotional-offer";
import { OFFER_CHECK_FAILED_MESSAGE, OFFER_ENDED_MESSAGE, OFFER_IN_USE_MESSAGE } from "../shared/promotional-offer";
import {
  PROMO_NOT_WITH_RETURN_DISCOUNT_MESSAGE,
  normalizePromoCode,
  promoBlockedByReturnDiscount,
  promoRejectMessage,
  type PromoTerms,
} from "../shared/promo-code";
import {
  PROMO_RESERVATION_MS,
  checkPromoForWebsiteBooking,
  movePromoReservation,
  promoHoldUntilPickup,
  releasePromoForCheckout,
  reservePromoForCheckout,
} from "./promo-checkout";
import { calculateAuthoritativeWebsiteQuote } from "../../../src/lib/quote-service";
import {
  calculateAirportToAirportQuote,
} from "../../../src/lib/quote";
import {
  PUBLIC_MINIBUS_UNAVAILABLE_CODE,
  PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE,
  ownerPricingEngineOptions,
  publicMinibusAllowed,
  publicMaxPassengers,
  publicVehicleRequiresPersonalQuote,
  MINIBUS_PERSONAL_QUOTE_CODE,
  vehiclePersonalQuoteMessage,
} from "../shared/owner-pricing-config";
import {
  LUGGAGE_CAPACITY_OWNER_REASON,
  applyPublicFivePlusLuggage,
  formatOwnerLargeBags,
  hasLuggageCapacityHold,
  isFivePlusLuggage,
} from "../shared/vehicle-capacity";
import {
  handleOwnerPricingRequest,
  handlePublicGetPricingConfig,
  isOwnerPricingPath,
  isPublicPricingConfigPath,
  loadOwnerPricingOrDefault,
} from "./owner-pricing-handlers";
import { handleStartingFares, isStartingFaresPath } from "./starting-fares";
import {
  handleOwnerProfitabilityTestRequest,
  isOwnerProfitabilityTestPath,
} from "./profitability-handlers";
import { applyProfitabilityProtection } from "./profitability";
import { isPositioningChargeActive, resolvePositioningChargeGbp } from "./positioning-charge";
import { resolveDublinTollAllowance } from "../shared/dublin-tolls";
import { handleOwnerSmartJourney, isOwnerSmartJourneyPath } from "./smart-journey-handlers";
import { handleFareRecommendationRoute, isFareRecommendationPath } from "./owner-fare-recommendation";
import { handleOwnerReservations, isOwnerReservationsPath } from "./booking-reservations-handlers";
import { ACTIVATION_PATHS, OFFERS_SWITCH_PATHS, REPAIR_CANCELLED_PATHS, handleOffersSwitch, handleRepairCancelled, handleReservationsActivation, scheduledManualJourneySync } from "./reservations-activation-handlers";
import { handleSelfCheckRoutes, scheduledSmartJourneySelfCheck, SELF_CHECK_CRON } from "./smart-journey-self-check-wiring";
import { DURATION_PREVIEW_PATHS, handleJourneyDurationPreview } from "./journey-duration-preview";
import { DURATION_APPLY_PATHS, handleJourneyDurationApply } from "./journey-duration-apply";
import { DURATION_RESIZE_PATHS, handleJourneyDurationResize } from "./journey-duration-resize";
import {
  emptyRunPreviewForced,
  evaluateEmptyRunSafely,
  handleOwnerEmptyRun,
  isOwnerEmptyRunPath,
  recheckEmptyRunPrice,
} from "./empty-run-handlers";
import {
  buildEmptyRunBookingFields,
  emptyRunPriceEndedMessage,
  type EmptyRunBookingFields,
  type EmptyRunRecheck,
} from "../shared/empty-run-record";
import {
  QUOTE_RECEIPT_REFRESH_MESSAGE,
  decideQuoteReceiptPayment,
  type QuoteReceiptClaims,
} from "./quote-receipt";
import { isProfitabilityProtectionActive } from "../../../src/lib/owner-profitability-settings";
import {
  resolveOpenWebsitePaymentTransferFares,
  resolvePaymentAirportContextFromAddresses,
  checkoutAmountsMatch,
  resolveSumUpChargeAmountGbp,
  buildFareMismatchPaymentError,
} from "../shared/open-website-payment-fares";
import {
  paymentErrorForRouteFailure,
  resolveRouteOutcomeWithRetry,
} from "../shared/route-reconfirmation";
import {
  configureStagingRouteFixture,
  resolveWorkerTripRouteMetricsForPayment,
} from "./resolve-route-metrics";
import {
  canonicalVehicleType,
  MINIBUS_VEHICLE,
  selectVehicleForParty,
} from "../../../src/lib/vehicle-selection";
import type { VehicleType } from "../../../src/lib/data";
import { getWhatsAppChat, listWhatsAppChats } from "./whatsapp-chat-log";
import { ownerAuthorized } from "./driver-auth";

type EmailBinding = {
  send(message: {
    to: string;
    from: string | { email: string; name?: string };
    subject: string;
    text?: string;
    replyTo?: string | { email: string; name?: string };
  }): Promise<{ messageId?: string }>;
};

type Env = {
  GOOGLE_PLACES_API_KEY: string;
  GETADDRESS_API_KEY?: string;
  IDEAL_POSTCODES_API_KEY?: string;
  BOOKING_TO_EMAIL?: string;
  BOOKING_FROM_EMAIL?: string;
  BOOKING_NOTIFICATION_EMAIL?: string;
  /** Optional override for the hidden customer-email copy. Falls back to the bookings mailbox. */
  OWNER_EMAIL_COPY_ADDRESS?: string;
  WEB3FORMS_ACCESS_KEY?: string;
  RESEND_API_KEY?: string;
  SUMUP_API_KEY?: string;
  SUMUP_MERCHANT_CODE?: string;
  /** "stripe" sends new website bookings to Stripe; anything else keeps SumUp. */
  PAYMENT_PROVIDER?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_PUBLISHABLE_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** "false" turns off card holds (authorise now, charge 24 hours before pickup). */
  STRIPE_HOLDS_ENABLED?: string;
  /** "false" stops holding the card when a short-notice request is sent. */
  STRIPE_SHORT_NOTICE_HOLDS?: string;
  /** Comma-separated emails that use Stripe when PAYMENT_PROVIDER=stripe-test. */
  STRIPE_TEST_EMAILS?: string;
  BOOKING_COUNTER?: KVNamespace;
  EMAIL?: EmailBinding;
  AERODATABOX_RAPIDAPI_KEY?: string;
  /** Set to "false" to stop adding flight-shaped diary entries for Flighty. */
  FLIGHTY_CALENDAR_EVENTS?: string;
  /** "false" stops automatic flight delay checks for airport collections. */
  FLIGHT_WATCH_ENABLED?: string;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
  TRACKING_STORE?: KVNamespace;
  DRIVER_ACCESS_KEY?: string;
  GOOGLE_REVIEW_URL?: string;
  /** Minutes after journey completion before automated Google review email (default 120). */
  REVIEW_REQUEST_DELAY_MINUTES?: string;
  OWNER_ACCESS_KEY?: string;
  /** Stage 1 driver accounts (D1). Also holds email promo codes (migration 0005). */
  DRIVER_DB?: D1Like;
  /** Optional pepper for hashed emails / IPs in the promo-code tables. Set once; never change. */
  PROMO_HASH_SECRET?: string;
  /** The 10% offers' own key (#1407, #1398), and theirs only. Without it there is no offer. See promotional-offer.ts. */
  SAVED_QUOTE_OFFER_HASH_SECRET?: string;
  /** Optional GPS audit retention override (seconds, min 30 days). */
  TRACKING_GPS_HISTORY_TTL_SECONDS?: string;
  /** Per-booking refund serialization (Durable Object). */
  MEET_GREET_COORDINATOR?: DurableObjectNamespace;
  REFUND_COORDINATOR?: DurableObjectNamespace;
  /** Per-request approve/decline/expire lock + deadline alarm (Durable Object). */
  SHORT_NOTICE_DECISION_COORDINATOR?: DurableObjectNamespace;
  /** Smart Journey Stage 2a: the fleet booking-reservations ledger (every driver and vehicle). */
  BOOKING_RESERVATIONS?: DurableObjectNamespace;
  /** Owner's mobile for approval WhatsApp alerts (secret). */
  OWNER_APPROVAL_WHATSAPP?: string;
  /** Optional dedicated HMAC secret for one-tap approval links (falls back to OWNER_ACCESS_KEY). */
  OWNER_APPROVAL_LINK_SECRET?: string;
  /** Per-fingerprint quote / contact email claim (Durable Object). */
  QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace;
  /** Bespoke Event / Business Class quote records (Durable Object, migration v7). */
  BESPOKE_QUOTE_COORDINATOR?: DurableObjectNamespace;
  /** Email Centre foundations (off unless EMAIL_CENTRE_ENABLED = "1"). */
  EMAIL_LEDGER?: DurableObjectNamespace;
  EMAIL_INDEX?: DurableObjectNamespace;
  EMAIL_CENTRE_ENABLED?: string;
  /** Social Media Centre (owner only, off unless "1"). Holds drafts; has no publishing code. */
  SOCIAL_CENTRE_ENABLED?: string;
  SOCIAL_CENTRE?: DurableObjectNamespace;
  /** Google review sequence store (one Durable Object). Unused until the owner switches the sequence on. */
  REVIEW_SEQUENCES?: DurableObjectNamespace;
  /** "1" only when the website build shows the booking-form line (owner approval needed). Unset = off. */
  REVIEW_NOTICE_SITE_LIVE?: string;
  RESEND_EMAIL_EVENTS_SECRET?: string;
  EMAIL_CENTRE_ALLOWLIST?: string;
  /** "1" turns on PUBLIC bespoke quote routes. Unset/anything else = off (default). */
  BESPOKE_QUOTES_ENABLED?: string;
  /** Private recommended fares in the Owner Dashboard. Off unless "1". */
  OWNER_FARE_RECOMMENDATIONS?: string;
  EVENTS_HUB_PUBLIC?: string;
  GITHUB_REBUILD_TOKEN?: string;
  GITHUB_REPOSITORY?: string;
  /** Cloudflare Turnstile secret (Worker secret). Public bespoke requests fail closed without it. */
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_ALLOWED_HOSTNAMES?: string;
  /** Signing secret for the separate bespoke delivery-events Resend webhook. Unset = route disabled. */
  RESEND_DELIVERY_WEBHOOK_SECRET?: string;
  /** Preview only: bespoke emails go only to these addresses. Never set in production. */
  BESPOKE_EMAIL_ALLOWLIST?: string;
  /** Google Ads API — Paid Booking click conversion upload after SumUp PAID. */
  GOOGLE_ADS_DEVELOPER_TOKEN?: string;
  GOOGLE_ADS_CLIENT_ID?: string;
  GOOGLE_ADS_CLIENT_SECRET?: string;
  GOOGLE_ADS_REFRESH_TOKEN?: string;
  GOOGLE_ADS_CUSTOMER_ID?: string;
  GOOGLE_ADS_LOGIN_CUSTOMER_ID?: string;
  GOOGLE_ADS_PAID_BOOKING_CONVERSION_ACTION_ID?: string;
  /** Salt for irreversible Ad Fraud visitor/IP hashes (Worker secret). */
  AD_FRAUD_HASH_SALT?: string;
  /** HMAC secret for open-website quote receipts. Worker-only. Never sent to the browser. */
  QUOTE_RECEIPT_SECRET?: string;
  SITE_ORIGIN?: string;
  RETURN_OFFER_LOCAL_TO_AIRPORT_DELAY_HOURS?: string;
  RETURN_OFFER_LAST_MINUTE_LOCAL_DELAY_HOURS?: string;
  RETURN_OFFER_AIRPORT_TO_LOCAL_DELAY_HOURS?: string;
  /** Isolated preview Worker only. Must never be set on production [vars]. */
  CUSTOMER_SMART_AVAILABILITY_PREVIEW_ENFORCE?: string;
  /** London hour (0–23) to send the current day's quote report. Default 19. */
  DAILY_QUOTE_REPORT_LONDON_HOUR?: string;
  /** WhatsApp Business Platform (Cloud API) — quote assistant. See docs/whatsapp-business-api.md. */
  /** Explicit provider: "360dialog" | "meta". Unset = legacy (D360_API_KEY wins). */
  WHATSAPP_PROVIDER?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  /** WhatsApp Business Account ID — Meta template list/create. */
  WHATSAPP_BUSINESS_ACCOUNT_ID?: string;
  WHATSAPP_GRAPH_VERSION?: string;
  WHATSAPP_BOT_ENABLED?: string;
  WHATSAPP_HANDOFF_HOURS?: string;
  /** 360dialog API key (Worker secret). Required when WHATSAPP_PROVIDER=360dialog (or legacy default). */
  D360_API_KEY?: string;
  /** Team WhatsApp number for handoffs when the assistant runs on a separate number. */
  WHATSAPP_TEAM_NUMBER?: string;
  /** "false" stops WhatsApp template messages (booking confirmed, on the way, driver details, review). */
  WHATSAPP_TEMPLATES_ENABLED?: string;
  WHATSAPP_FOLLOW_UP_MINUTES?: string;
  /** Anthropic API key (Worker secret) — WhatsApp assistant answers customer questions. */
  ANTHROPIC_API_KEY?: string;
  /** "1" switches on the weekly events automation (owner approval required; see events-automation.ts). */
  EVENTS_AUTOMATION?: string;
  /**
   * Shared secret fonio sends on every /voice/* request
   * (Authorization: Bearer … or X-Voice-Secret). Worker secret only.
   */
  VOICE_WEBHOOK_SECRET?: string;
  /**
   * When "1"/"true"/"yes", allow /voice/send-link and /voice/provisional-booking.
   * Leave unset while live-testing quotation + address search only.
   */
  VOICE_ENABLE_BOOKING_TOOLS?: string;
};

type QuoteLeadRequestBody = QuoteLeadDetails & {
  fingerprint?: string;
  kind?: QuoteLeadKind;
  /** When true, only record the session — used by tests / gradual rollout. */
  skipEmail?: boolean;
};

type BookingRequestBody = {
  customerName?: string;
  message?: string;
  /** When false, skip owner notification email (e.g. WhatsApp-only path). */
  sendEmail?: boolean;
  /** Coarse, consent-aware owner email label; never a raw tracking value. */
  acquisitionSource?: unknown;
  booking?: TransferBookingEvent;
  tour?: TourBookingEvent;
};

const DEFAULT_BOOKING_EMAIL = "bookings@myairporttaxini.co.uk";
function ownerInbox(_env?: { BOOKING_TO_EMAIL?: string }): string {
  return DEFAULT_BOOKING_EMAIL;
}

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
    },
  });
}

function parseDriverRoute(
  pathname: string,
):
  | "jobs"
  | "sharing"
  | "location"
  | "location-history"
  | "bookings-update"
  | "status"
  | "assign"
  | "deassign"
  | "assignment-response"
  | "roster"
  | "vehicle"
  | "vehicle-profiles"
  | "portal-exchange"
  | "portal-sign-out"
  | "portal-remember-key"
  | "portal-revoke-profile"
  | null {
  if (pathname === "/driver/jobs" || pathname === "/api/driver/jobs") {
    return "jobs";
  }

  if (pathname === "/driver/portal/exchange" || pathname === "/api/driver/portal/exchange") {
    return "portal-exchange";
  }

  if (pathname === "/driver/portal/sign-out" || pathname === "/api/driver/portal/sign-out") {
    return "portal-sign-out";
  }

  if (pathname === "/driver/portal/remember-key" || pathname === "/api/driver/portal/remember-key") {
    return "portal-remember-key";
  }

  if (pathname === "/driver/portal/revoke-profile" || pathname === "/api/driver/portal/revoke-profile") {
    return "portal-revoke-profile";
  }

  if (pathname === "/driver/status" || pathname === "/api/driver/status") {
    return "status";
  }

  if (pathname === "/driver/roster" || pathname === "/api/driver/roster") {
    return "roster";
  }

  if (pathname === "/driver/vehicle/profiles" || pathname === "/api/driver/vehicle/profiles") {
    return "vehicle-profiles";
  }

  if (pathname === "/driver/vehicle" || pathname === "/api/driver/vehicle") {
    return "vehicle";
  }

  if (pathname === "/driver/bookings/update" || pathname === "/api/driver/bookings/update") {
    return "bookings-update";
  }

  if (pathname === "/driver/assign" || pathname === "/api/driver/assign") {
    return "assign";
  }

  if (pathname === "/driver/deassign" || pathname === "/api/driver/deassign") {
    return "deassign";
  }

  if (pathname === "/driver/assignment" || pathname === "/api/driver/assignment") {
    return "assignment-response";
  }

  if (pathname === "/driver/sharing" || pathname === "/api/driver/sharing") {
    return "sharing";
  }

  if (pathname === "/driver/location" || pathname === "/api/driver/location") {
    return "location";
  }

  if (pathname === "/driver/location-history" || pathname === "/api/driver/location-history") {
    return "location-history";
  }

  return null;
}

function handleContactVCardRequest(request: Request, origin: string | null): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const forceDownload =
    url.searchParams.get("download") === "1" || url.searchParams.get("dl") === "1";
  const ua = request.headers.get("User-Agent") || "";
  // Chrome (CriOS) + Google Search app (GSA) prefer / also accept text/x-vcard.
  const preferXVcard =
    url.searchParams.get("mime") === "x-vcard" ||
    /CriOS|GSA\//i.test(ua);

  const headers = new Headers(corsHeaders(origin));
  // iPhone Safari: text/vcard (no Content-Disposition) opens Create New Contact.
  // Chrome for iPhone also accepts text/vcard; text/x-vcard helps older CriOS builds.
  // Forcing a file download (octet-stream + attachment) keeps the logo from Files.
  // Do not send Content-Disposition for the inline case — even "inline; filename="
  // makes many phones show a file preview / download instead of Create New Contact.
  if (forceDownload) {
    headers.set("Content-Type", "application/octet-stream");
    headers.set(
      "Content-Disposition",
      'attachment; filename="My-Airport-Taxi-NI.vcf"',
    );
  } else if (preferXVcard) {
    headers.set("Content-Type", "text/x-vcard; charset=utf-8");
  } else {
    headers.set("Content-Type", "text/vcard; charset=utf-8");
  }
  headers.set("Cache-Control", "public, max-age=60");
  headers.set("Content-Length", String(new TextEncoder().encode(CONTACT_VCARD).length));

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  return new Response(CONTACT_VCARD, { status: 200, headers });
}

function routePath(
  pathname: string,
):
  | "addresses"
  | "geocode"
  | "bookings"
  | "quote-leads"
  | "quote-stats"
  | "payments"
  | "payments-confirm"
  | "payments-webhook"
  | "bookings-refund"
  | "ad-fraud-ingest"
  | "ad-fraud-admin"
  | "ad-fraud-admin-visitor"
  | "paid-bookings-refund-diagnostics"
  | "paid-bookings-refund-test-checkout"
  | "paid-bookings-refund-test-list"
  | "paid-bookings-refund-test-refund"
  | "paid-bookings-refund-test-ensure-tracking"
  | "paid-bookings-amendment-test-seed"
  | "paid-bookings-amendment-test-list"
  | "paid-bookings-financial-summary"
  | "owner-driver-payments"
  | "owner-driver-payments-record"
  | "owner-driver-payments-correct"
  | "paid-bookings-cash-collected"
  | "paid-bookings"
  | "paid-bookings-resend"
  | "paid-bookings-return-offer-send"
  | "paid-bookings-edit"
  | "paid-bookings-updated-confirmation"
  | "paid-bookings-review-request"
  | "paid-bookings-reopen-job"
  | "paid-bookings-pending"
  | "paid-bookings-finalize"
  | "paid-bookings-reconcile-transactions"
  | "booking-jobs"
  | "booking-jobs-mark-paid"
  | "booking-jobs-assign-driver"
  | "driver-accept"
  | "driver-accept-confirm"
  | "flights"
  | "calendar-status"
  | "email-status"
  | "payment-status"
  | "marketing-opt-in"
  | "marketing-unsubscribe"
  | null {
  if (pathname === "/addresses" || pathname === "/api/addresses") {
    return "addresses";
  }

  if (pathname === "/geocode" || pathname === "/api/geocode") {
    return "geocode";
  }

  if (pathname === "/bookings" || pathname === "/api/bookings") {
    return "bookings";
  }

  if (pathname === "/quote-leads" || pathname === "/api/quote-leads") {
    return "quote-leads";
  }

  if (pathname === "/quote-stats" || pathname === "/api/quote-stats") {
    return "quote-stats";
  }

  if (pathname === "/payments/confirm" || pathname === "/api/payments/confirm") {
    return "payments-confirm";
  }

  if (pathname === "/payments/webhook" || pathname === "/api/payments/webhook") {
    return "payments-webhook";
  }

  if (pathname === "/payments" || pathname === "/api/payments") {
    return "payments";
  }

  if (pathname === "/bookings/refund" || pathname === "/api/bookings/refund" || pathname === "/bookings/refund-status" || pathname === "/bookings/refund-paid-another-way") {
    return "bookings-refund";
  }
  if (isAdFraudIngestPath(pathname)) {
    return "ad-fraud-ingest";
  }
  if (isAdFraudAdminVisitorPath(pathname)) {
    return "ad-fraud-admin-visitor";
  }
  if (isAdFraudAdminSummaryPath(pathname)) {
    return "ad-fraud-admin";
  }

  if (isRefundDiagnosticsPath(pathname)) {
    return "paid-bookings-refund-diagnostics";
  }

  if (isRefundTestCheckoutPath(pathname)) {
    return "paid-bookings-refund-test-checkout";
  }
  if (isRefundTestListPath(pathname)) {
    return "paid-bookings-refund-test-list";
  }
  if (isRefundTestRefundPath(pathname)) {
    return "paid-bookings-refund-test-refund";
  }
  if (isRefundTestEnsureTrackingPath(pathname)) {
    return "paid-bookings-refund-test-ensure-tracking";
  }
  if (isAmendmentTestSeedPath(pathname)) {
    return "paid-bookings-amendment-test-seed";
  }
  if (isAmendmentTestListPath(pathname)) {
    return "paid-bookings-amendment-test-list";
  }

  if (isPaidBookingResendPath(pathname)) {
    return "paid-bookings-resend";
  }

  if (isManualReturnOfferSendPath(pathname)) {
    return "paid-bookings-return-offer-send";
  }

  if (isPaidBookingEditPath(pathname)) {
    return "paid-bookings-edit";
  }

  if (isPaidBookingUpdatedConfirmationPath(pathname)) {
    return "paid-bookings-updated-confirmation";
  }

  if (isReviewRequestSendPath(pathname)) {
    return "paid-bookings-review-request";
  }

  if (isReopenJobPath(pathname)) {
    return "paid-bookings-reopen-job";
  }

  if (isFinalizeCheckoutPath(pathname)) {
    return "paid-bookings-finalize";
  }

  if (isReconcileSumUpTransactionsPath(pathname)) {
    return "paid-bookings-reconcile-transactions";
  }

  if (isPendingCheckoutsListPath(pathname)) {
    return "paid-bookings-pending";
  }

  if (isPaidBookingsFinancialSummaryPath(pathname)) {
    return "paid-bookings-financial-summary";
  }

  if (isOwnerDriverPaymentsRecordPath(pathname)) {
    return "owner-driver-payments-record";
  }

  if (isOwnerDriverPaymentsCorrectPath(pathname)) {
    return "owner-driver-payments-correct";
  }

  if (isOwnerDriverPaymentsPath(pathname)) {
    return "owner-driver-payments";
  }

  if (isPaidBookingCashCollectedPath(pathname)) {
    return "paid-bookings-cash-collected";
  }

  if (isPaidBookingsListPath(pathname)) {
    return "paid-bookings";
  }

  if (pathname === "/booking-jobs/mark-paid" || pathname === "/api/booking-jobs/mark-paid") {
    return "booking-jobs-mark-paid";
  }

  if (
    pathname === "/booking-jobs/assign-driver" ||
    pathname === "/api/booking-jobs/assign-driver"
  ) {
    return "booking-jobs-assign-driver";
  }

  if (pathname === "/booking-jobs" || pathname === "/api/booking-jobs") {
    return "booking-jobs";
  }

  if (pathname === "/driver-accept/confirm" || pathname === "/api/driver-accept/confirm") {
    return "driver-accept-confirm";
  }

  if (pathname === "/driver-accept" || pathname === "/api/driver-accept") {
    return "driver-accept";
  }

  if (pathname === "/flights" || pathname === "/api/flights") {
    return "flights";
  }

  if (pathname === "/calendar-status" || pathname === "/api/calendar-status") {
    return "calendar-status";
  }

  if (pathname === "/email-status" || pathname === "/api/email-status") {
    return "email-status";
  }

  if (pathname === "/payment-status" || pathname === "/api/payment-status") {
    return "payment-status";
  }

  if (pathname === "/marketing/opt-in" || pathname === "/api/marketing/opt-in") {
    return "marketing-opt-in";
  }

  if (pathname === "/marketing/unsubscribe" || pathname === "/api/marketing/unsubscribe") {
    return "marketing-unsubscribe";
  }

  return null;
}

async function sendBookingEmail(
  env: Env,
  customerName: string,
  message: string,
  bookingReference: string | null,
  attribution?: unknown,
  priceUrl?: string | null,
  bookingSource?: { value: unknown },
): Promise<void> {
  const toEmail = ownerInbox(env);
  const priceBlock = priceUrl
    ? `SEND A PRICE\nTap to see this request, type your fare and send it to the customer with a card payment link:\n${priceUrl}\n\n`
    : "";
  const sourceBlock = bookingSource ? `Source: ${quoteAcquisitionSourceLabel(bookingSource.value)}\n\n` : "";
  const referencedBody = bookingReference
    ? `${priceBlock}Request reference: ${bookingReference}\n\n${sourceBlock}${message}`
    : `${priceBlock}${sourceBlock}${message}`;
  const attributionLines = formatAdsAttributionForOwner(attribution);
  const body = attributionLines.length > 0
    ? `${referencedBody}\n\nATTRIBUTION\n${"=".repeat(40)}\n${attributionLines.join("\n")}`
    : referencedBody;
  const subject = bookingReference
    ? `New request ${bookingReference} — ${customerName}`
    : `New request — ${customerName}`;

  await sendEmail(env, {
    to: toEmail,
    subject,
    body,
  });
}

async function allocateBookingReference(env: Env): Promise<string | null> {
  if (!env.BOOKING_COUNTER) {
    return null;
  }

  const counterKey = "next_booking_ref";
  const stored = await env.BOOKING_COUNTER.get(counterKey);
  let refNumber = stored ? Number(stored) : STARTING_BOOKING_REF;

  if (!Number.isFinite(refNumber) || refNumber < STARTING_BOOKING_REF) {
    refNumber = STARTING_BOOKING_REF;
  }

  await env.BOOKING_COUNTER.put(counterKey, String(refNumber + 1));
  return formatBookingReference(refNumber);
}

function calendarConfigured(env: Env): boolean {
  return Boolean(
    env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() &&
      env.GOOGLE_CALENDAR_ID?.trim(),
  );
}

async function logBookingCalendar(
  env: Env,
  body: BookingRequestBody,
  customerName: string,
  message: string,
): Promise<{ logged: boolean; events?: number; eventIds?: string[]; error?: string }> {
  if (!calendarConfigured(env)) {
    return { logged: false };
  }

  try {
    const eventIds = await logBookingsToGoogleCalendar({
      serviceAccountJson: env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!,
      calendarId: env.GOOGLE_CALENDAR_ID!.trim(),
      customerName,
      message,
      booking: body.booking ?? null,
      tour: body.tour ?? null,
    });
    return { logged: true, events: eventIds.length, eventIds };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown calendar error";
    console.error("Google Calendar booking log failed", detail);
    return { logged: false, error: detail };
  }
}

async function logPaidBookingCalendar(
  env: Env,
  booking: PaidBookingDetails,
  amountPaid: string,
  paymentReference: string,
): Promise<{
  logged: boolean;
  events?: number;
  eventIds?: string[];
  calendarEventIdsByLeg?: { outbound?: string; return?: string };
  error?: string;
}> {
  if (!calendarConfigured(env)) {
    return { logged: false, eventIds: [] };
  }

  try {
    const eventIds = await logBookingsToGoogleCalendar({
      serviceAccountJson: env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!,
      calendarId: env.GOOGLE_CALENDAR_ID!.trim(),
      customerName: booking.customerName,
      message: "",
      booking: {
        customerName: booking.customerName,
        customerEmail: booking.customerEmail,
        mobileNumber: booking.mobileNumber,
        tripLabel: booking.tripLabel,
        pickupLabel: booking.pickupLabel,
        dropoffLabel: booking.dropoffLabel,
        returnJourney: booking.returnJourney,
        tripDate: booking.tripDate,
        tripTime: booking.tripTime,
        returnDate: booking.returnDate,
        returnTime: booking.returnTime,
        flightNumber: booking.flightNumber,
        returnFlightNumber: booking.returnFlightNumber,
        passengers: booking.passengers,
        suitcases: booking.suitcases,
        childSeats: booking.childSeats,
        childSeatNotes: booking.childSeatNotes,
        vehicle: booking.vehicle,
        estimatedPrice: amountPaid,
        isAirportTrip: booking.isAirportTrip,
        amountPaid,
        paymentReference,
        paid: true,
      },
    });
    if (env.FLIGHTY_CALENDAR_EVENTS?.trim().toLowerCase() !== "false") {
      try {
        const accessToken = await getGoogleAccessToken(
          parseServiceAccountJson(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!),
        );
        const flighty = await logFlightyFlightEvents({
          accessToken,
          calendarId: env.GOOGLE_CALENDAR_ID!.trim(),
          apiKey: env.AERODATABOX_RAPIDAPI_KEY,
          booking,
          paymentReference,
        });
        if (flighty.skipped.length) {
          console.log("Flighty flight entry skipped", paymentReference, flighty.skipped.join(","));
        }
      } catch (error) {
        console.error(
          "Flighty flight entry failed",
          paymentReference,
          error instanceof Error ? error.message : "",
        );
      }
    }
    return {
      logged: true,
      events: eventIds.length,
      eventIds,
      calendarEventIdsByLeg: {
        ...(eventIds[0] ? { outbound: eventIds[0] } : {}),
        ...(booking.returnJourney && eventIds[1] ? { return: eventIds[1] } : {}),
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown calendar error";
    console.error("Google Calendar paid booking log failed", detail);
    return { logged: false, error: detail };
  }
}

function parsePaidBookingDetails(body: Record<string, unknown>): PaidBookingDetails | null {
  const booking = body.booking;
  if (!booking || typeof booking !== "object") {
    return null;
  }

  const details = booking as Record<string, unknown>;
  const customerName = String(details.customerName ?? "").trim();
  const customerEmail = String(details.customerEmail ?? "").trim();
  const mobileNumber = String(details.mobileNumber ?? "").trim();

  if (!customerName || !customerEmail || !mobileNumber) {
    return null;
  }

  if (details.passengers == null || details.suitcases == null) {
    return null;
  }
  const passengers = Number(details.passengers);
  const suitcases = Number(details.suitcases);
  if (!isValidCapacityPassengerCount(passengers)) {
    return null;
  }
  if (!isValidCapacitySuitcaseCount(suitcases)) {
    return null;
  }

  const parsed: PaidBookingDetails = {
    terminalAccessChoices: parseTerminalAccessChoices(details.terminalAccessChoices),
    customerName,
    customerEmail,
    mobileNumber,
    tripLabel: String(details.tripLabel ?? "").trim(),
    pickupLabel: String(details.pickupLabel ?? "").trim(),
    dropoffLabel: String(details.dropoffLabel ?? "").trim(),
    returnJourney: Boolean(details.returnJourney),
    tripDate: String(details.tripDate ?? "").trim(),
    tripTime: String(details.tripTime ?? "").trim(),
    returnDate: String(details.returnDate ?? "").trim(),
    returnTime: String(details.returnTime ?? "").trim(),
    flightNumber: String(details.flightNumber ?? "").trim(),
    returnFlightNumber: String(details.returnFlightNumber ?? "").trim() || undefined,
    passengers,
    suitcases,
    ...(details.suitcasesExact === false
      ? { suitcasesExact: false as const }
      : details.suitcasesExact === true
        ? { suitcasesExact: true as const }
        : {}),
    childSeats: parseChildSeatsInput(details.childSeats),
    ...(parseChildSeatNotesInput(details.childSeatNotes)
      ? { childSeatNotes: parseChildSeatNotesInput(details.childSeatNotes) }
      : {}),
    vehicle: String(details.vehicle ?? "").trim(),
    journeyDistance: String(details.journeyDistance ?? "").trim() || undefined,
    journeyDuration: String(details.journeyDuration ?? "").trim() || undefined,
    isAirportTrip: Boolean(details.isAirportTrip),
    airportCode: String(details.airportCode ?? "").trim().toUpperCase() || undefined,
    isFromAirport: details.isFromAirport === undefined ? undefined : Boolean(details.isFromAirport),
    ...(typeof details.journeyKind === "string" && details.journeyKind.trim()
      ? { journeyKind: details.journeyKind.trim() }
      : {}),
    ...(typeof details.pickupAirportCode === "string" && details.pickupAirportCode.trim()
      ? { pickupAirportCode: details.pickupAirportCode.trim().toUpperCase() }
      : {}),
    ...(typeof details.dropoffAirportCode === "string" && details.dropoffAirportCode.trim()
      ? { dropoffAirportCode: details.dropoffAirportCode.trim().toUpperCase() }
      : {}),
    ...(details.isAirportToAirport === true ? { isAirportToAirport: true } : {}),
    // Website quote session id: lets finalize mark the funnel "paid" and the quote as booked.
    ...(typeof details.quoteTransactionId === "string" &&
    isQuoteTransactionId(details.quoteTransactionId.trim().toLowerCase())
      ? { quoteTransactionId: details.quoteTransactionId.trim().toLowerCase() }
      : {}),
    ...(typeof details.expressDropOffSelected === "boolean"
      ? { expressDropOffSelected: details.expressDropOffSelected }
      : {}),
    ...(typeof details.expressDropOffFee === "number" && Number.isFinite(details.expressDropOffFee)
      ? { expressDropOffFee: Math.round(Number(details.expressDropOffFee) * 100) / 100 }
      : {}),
    ...(details.expressDropOffAirport === "BFS" || details.expressDropOffAirport === "BHD"
      ? { expressDropOffAirport: details.expressDropOffAirport }
      : details.expressDropOffAirport === null
        ? { expressDropOffAirport: null }
        : {}),
    ...(details.outboundAirportAccessOption === "express" ||
    details.outboundAirportAccessOption === "free" ||
    details.outboundAirportAccessOption === "meet-greet"
      ? { outboundAirportAccessOption: details.outboundAirportAccessOption }
      : {}),
    ...(details.returnAirportAccessOption === "express" ||
    details.returnAirportAccessOption === "free" ||
    details.returnAirportAccessOption === "meet-greet"
      ? { returnAirportAccessOption: details.returnAirportAccessOption }
      : {}),
    ...(details.airportAccessOption === "express" ||
    details.airportAccessOption === "free" ||
    details.airportAccessOption === "meet-greet"
      ? { airportAccessOption: details.airportAccessOption }
      : {}),
    ...(typeof details.journeyFareBeforePromotionsGbp === "number" &&
    Number.isFinite(details.journeyFareBeforePromotionsGbp)
      ? {
          journeyFareBeforePromotionsGbp:
            Math.round(Number(details.journeyFareBeforePromotionsGbp) * 100) / 100,
        }
      : {}),
    ...(typeof details.originalEligibleJourneyPriceGbp === "number" &&
    Number.isFinite(details.originalEligibleJourneyPriceGbp)
      ? {
          originalEligibleJourneyPriceGbp:
            Math.round(Number(details.originalEligibleJourneyPriceGbp) * 100) / 100,
        }
      : {}),
    ...(typeof details.returnJourneySavingGbp === "number" &&
    Number.isFinite(details.returnJourneySavingGbp)
      ? {
          returnJourneySavingGbp:
            Math.round(Number(details.returnJourneySavingGbp) * 100) / 100,
        }
      : {}),
    ...(typeof details.totalPromotionalSavingGbp === "number" &&
    Number.isFinite(details.totalPromotionalSavingGbp)
      ? {
          totalPromotionalSavingGbp:
            Math.round(Number(details.totalPromotionalSavingGbp) * 100) / 100,
        }
      : {}),
    ...(typeof details.airportAccessChargeGbp === "number" &&
    Number.isFinite(details.airportAccessChargeGbp)
      ? {
          airportAccessChargeGbp:
            Math.round(Number(details.airportAccessChargeGbp) * 100) / 100,
        }
      : {}),
    ...(typeof details.journeyFareAfterPromotionsGbp === "number" &&
    Number.isFinite(details.journeyFareAfterPromotionsGbp)
      ? {
          journeyFareAfterPromotionsGbp:
            Math.round(Number(details.journeyFareAfterPromotionsGbp) * 100) / 100,
        }
      : {}),
    ...(typeof details.nightWeekendSurchargeGbp === "number" &&
    Number.isFinite(details.nightWeekendSurchargeGbp)
      ? {
          nightWeekendSurchargeGbp:
            Math.round(Number(details.nightWeekendSurchargeGbp) * 100) / 100,
        }
      : {}),
    ...(typeof details.finalAmountPayableGbp === "number" &&
    Number.isFinite(details.finalAmountPayableGbp)
      ? {
          finalAmountPayableGbp:
            Math.round(Number(details.finalAmountPayableGbp) * 100) / 100,
        }
      : {}),
    termsAcceptedAt: String(details.termsAcceptedAt ?? "").trim() || undefined,
    termsVersion: String(details.termsVersion ?? "").trim() || undefined,
    marketingOptIn: details.marketingOptIn === true ? true : undefined,
    marketingOptInAt: String(details.marketingOptInAt ?? "").trim() || undefined,
    marketingConsentVersion: String(details.marketingConsentVersion ?? "").trim() || undefined,
    ...(parseHeardAbout(details.heardAbout) ? { heardAbout: parseHeardAbout(details.heardAbout) } : {}),
    attribution: sanitizeAdsAttribution(details.attribution),
  };

  // Hard gate — incomplete bookings must never open SumUp.
  if (getPaymentBookingBlockers(parsed).length > 0) {
    return null;
  }

  return parsed;
}

/** SumUp description: journey context + name + checkout ref only (no email/mobile). */
function stripContactPiiFromDescription(text: string): string {
  return text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/gi, "")
    .replace(/(?:\+?\d[\d\s().-]{8,}\d)/g, "")
    .replace(/\s*[·•]\s*/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s*—\s*/g, " — ")
    .replace(/^(?:—\s*)+|(?:\s*—)+$/g, "")
    .trim();
}

function buildSumUpCheckoutDescription(
  baseDescription: string,
  booking: PaidBookingDetails,
  checkoutReference: string,
): string {
  let base = stripContactPiiFromDescription(baseDescription);
  const name = booking.customerName.trim();
  const ref = checkoutReference.trim();

  if (name) {
    if (!base.toLowerCase().includes(name.toLowerCase())) {
      // Drop a leftover partial name after stripping email/mobile (e.g. "… — Elwyn").
      base = base.replace(/\s—\s+[A-Za-z][A-Za-z'-]{1,40}$/u, "").trim();
      base = base ? `${base} — ${name}` : name;
    }
  }

  if (ref && !base.includes(ref)) {
    base = base ? `${base} — ${ref}` : ref;
  }

  return base.replace(/\s+/g, " ").trim().slice(0, 140);
}

function createQuoteLeadMarkerStore(env: Env): QuoteLeadMarkerStore {
  if (env.QUOTE_LEAD_COORDINATOR) {
    const ns = env.QUOTE_LEAD_COORDINATOR;
    return {
      peek: (fingerprint) => coordinatorPeek(ns, fingerprint),
      claim: (fingerprint) => coordinatorClaim(ns, fingerprint),
      release: (fingerprint) => coordinatorRelease(ns, fingerprint),
    };
  }

  // Same-isolate fallback when the Durable Object binding is missing (local tests).
  // Never uses KV/cache get-then-put.
  return createSerializedQuoteLeadMarkerStore();
}

function parseQuoteLeadBody(body: QuoteLeadRequestBody): QuoteLeadDetails | null {
  const tripLabel = body.tripLabel?.trim() ?? "";
  const pickupLabel = body.pickupLabel?.trim() ?? "";
  const dropoffLabel = body.dropoffLabel?.trim() ?? "";
  const tripDate = body.tripDate?.trim() ?? "";
  const tripTime = body.tripTime?.trim() ?? "";
  const vehicle = body.vehicle?.trim() ?? "";
  const estimatedPrice = body.estimatedPrice?.trim() ?? "";

  if (!tripLabel || !pickupLabel || !dropoffLabel || !vehicle || !estimatedPrice) {
    return null;
  }

  if (body.passengers == null || body.suitcases == null) {
    return null;
  }
  const passengers = Number(body.passengers);
  const suitcases = Number(body.suitcases);

  if (!Number.isFinite(passengers) || passengers < 1 || !Number.isFinite(suitcases) || suitcases < 0) {
    return null;
  }
  if (!isValidCapacityPassengerCount(passengers) || !isValidCapacitySuitcaseCount(suitcases)) {
    return null;
  }

  return {
    tripLabel,
    pickupLabel,
    dropoffLabel,
    returnJourney: Boolean(body.returnJourney),
    tripDate: tripDate || undefined,
    tripTime: tripTime || undefined,
    returnDate: body.returnDate?.trim() || undefined,
    returnTime: body.returnTime?.trim() || undefined,
    passengers,
    suitcases,
    vehicle,
    estimatedPrice,
    journeyDistance: body.journeyDistance?.trim() || undefined,
    journeyDuration: body.journeyDuration?.trim() || undefined,
    isAirportTrip: Boolean(body.isAirportTrip),
    quoteTransactionId: body.quoteTransactionId?.trim() || undefined,
    airportCode: body.airportCode?.trim() || undefined,
    journeyFareGbp:
      typeof body.journeyFareGbp === "number" ? body.journeyFareGbp : undefined,
    airportAccessOption: body.airportAccessOption?.trim() || undefined,
    airportAccessFeeGbp:
      typeof body.airportAccessFeeGbp === "number" ? body.airportAccessFeeGbp : undefined,
    totalGbp: typeof body.totalGbp === "number" ? body.totalGbp : undefined,
    source: body.source === "bot" ? "bot" : "website",
    acquisitionSource: normalizeQuoteAcquisitionSource(body.source === "bot" ? undefined : body.acquisitionSource),
    customerName: typeof body.customerName === "string" ? body.customerName : undefined,
    customerEmail: typeof body.customerEmail === "string" ? body.customerEmail : undefined,
    mobileNumber: typeof body.mobileNumber === "string" ? body.mobileNumber : undefined,
  };
}

async function allowBookingFunnelRequest(request: Request, env: Env): Promise<boolean> {
  if (!env.QUOTE_LEAD_COORDINATOR) return false;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`booking-funnel:${ip}`));
  const key = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  const ns = env.QUOTE_LEAD_COORDINATOR;
  const response = await ns.get(ns.idFromName(`booking-funnel-rate:${key}`)).fetch("https://quote-lead-coordinator/limit", { method: "POST" });
  return (await response.json() as { allowed?: boolean }).allowed === true;
}

async function handleQuoteLeadRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  let body: QuoteLeadRequestBody;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const funnelEvent = isBookingFunnelEvent(body?.kind) ? body.kind : null;
  if (funnelEvent) {
    if (!env.TRACKING_STORE || !env.QUOTE_LEAD_COORDINATOR) return json({ error: "Tracking unavailable" }, 503, origin);
    if (!await allowBookingFunnelRequest(request, env)) return json({ error: "Too many requests" }, 429, origin);
    if (!body || typeof body !== "object" || JSON.stringify(body).length > 8000 ||
        [body.tripLabel, body.pickupLabel, body.dropoffLabel, body.vehicle, body.estimatedPrice, body.quoteTransactionId].some(v => typeof v !== "string" || v.length > 500) ||
        [body.tripDate, body.tripTime, body.returnDate, body.returnTime, body.airportCode, body.airportAccessOption, body.journeyDistance, body.journeyDuration, body.fingerprint].some(v => v != null && (typeof v !== "string" || v.length > 500))) {
      return json({ error: "Invalid booking event" }, 400, origin);
    }
  }
  const parsedDetails = parseQuoteLeadBody(body);
  if (!parsedDetails) {
    return json({ error: "Missing required fields" }, 400, origin);
  }
  const quoteLeadPricing = await loadOwnerPricingOrDefault(env);
  const quoteLeadMinibusOn = quoteLeadPricing.minibus.publicEnabled === true;
  if (!isValidPublicPassengerCount(parsedDetails.passengers, quoteLeadMinibusOn)) {
    return json({ error: publicPassengerLimitMessage(quoteLeadMinibusOn) }, 400, origin);
  }
  if (!isValidPublicSuitcaseCount(parsedDetails.suitcases, quoteLeadMinibusOn)) {
    return json({ error: publicSuitcaseLimitMessage(quoteLeadMinibusOn) }, 400, origin);
  }
  const details = sanitizeQuoteLeadAutomaticPrice(parsedDetails);

  if (funnelEvent) {
    const txn = details.quoteTransactionId?.trim().toLowerCase() || "";
    if (!isQuoteTransactionId(txn)) return json({ error: "Invalid tracking reference" }, 400, origin);
    await recordBookingFunnelEvent(env.TRACKING_STORE!, txn, funnelEvent);
    let emailed = false;
    if (funnelEvent === "booking_started") {
      emailed = await sendBookingStartedAlert(details, createQuoteLeadMarkerStore(env), async (subject, message) => {
        const result = await trySendOwnerOperationalEmail(env, { to: ownerInbox(env), subject, body: message,
          idempotencyKey: `booking-started-${txn}` });
        return result.sent;
      });
      // Same dedupe as the email claim — push only when the first booking-started alert succeeded.
      // Never blocks the customer; prefs default OFF for the quotes category.
      if (emailed) {
        await notifyOwnerPush(env, buildQuoteInterestPushNotice("booking_started", details)).catch(() => undefined);
      }
    }
    return json({ ok: true, recorded: true, emailed }, 200, origin);
  }
  const fingerprint = body.fingerprint?.trim() ?? "";
  if (!fingerprint || fingerprint.length > 512) {
    return json({ error: "Missing quote fingerprint" }, 400, origin);
  }

  const kind: QuoteLeadKind = body.kind === "contact" ? "contact" : "quote";

  const txn =
    details.quoteTransactionId?.trim() ||
    (fingerprint.startsWith("txn:") || fingerprint.startsWith("txn-contact:")
      ? fingerprint.replace(/^txn(?:-contact)?:/, "")
      : "");

  let recorded = false;
  let created = false;
  if (quoteSessionStoreConfigured(env.TRACKING_STORE) && isQuoteTransactionId(txn)) {
    try {
      const result = await upsertQuoteSession(env.TRACKING_STORE, {
        quoteTransactionId: txn,
        pickupLabel: details.pickupLabel,
        dropoffLabel: details.dropoffLabel,
        airportCode: details.airportCode,
        journeyDirection: details.tripLabel,
        tripLabel: details.tripLabel,
        returnJourney: details.returnJourney,
        passengers: details.passengers,
        suitcases: details.suitcases,
        vehicle: details.vehicle,
        journeyFareGbp: details.journeyFareGbp,
        airportAccessOption: details.airportAccessOption,
        airportAccessFeeGbp: details.airportAccessFeeGbp,
        totalGbp: details.totalGbp ?? parseGbpAmount(details.estimatedPrice),
        estimatedPriceLabel: details.estimatedPrice,
        source: details.source === "bot" ? "bot" : "website",
      });
      recorded = true;
      created = result.created;
    } catch (error) {
      console.error("Quote session upsert failed", error);
    }
  } else {
    recorded = true;
  }

  let quoteLeadsTotal: number | null = null;
  if (created) {
    try {
      quoteLeadsTotal = await recordQuoteLeadSent(env);
    } catch (error) {
      console.error("Quote lead counter failed", error);
    }
  }

  let emailed = false;
  let contactEmailed = false;
  try {
    const notify = await runQuoteLeadNotification({
      details,
      kind,
      skipEmail: body.skipEmail === true,
      store: createQuoteLeadMarkerStore(env),
      sendEmail: async (subject, bodyText) => {
        const send = await trySendOwnerOperationalEmail(env, {
          to: ownerInbox(env),
          subject,
          body: bodyText,
        });
        if (!send.sent) {
          console.error("Quote lead owner email failed", send.error);
        }
        return send.sent;
      },
    });
    emailed = notify.emailed;
    contactEmailed = notify.contactEmailed;
    // Quote-interest push uses the same Durable Object email claim: only after a successful
    // first send for this quoteTransactionId / contact fingerprint. Inbox email classification
    // still ignores these subjects so mailbox forwarding cannot double-notify.
    if (notify.quoteEmailed) {
      await notifyOwnerPush(env, buildQuoteInterestPushNotice("viewed", details)).catch(() => undefined);
    }
    if (notify.contactEmailed) {
      await notifyOwnerPush(env, buildQuoteInterestPushNotice("contact", details)).catch(() => undefined);
    }
    if (kind === "contact" && env.TRACKING_STORE) {
      // One "your quote is waiting" email about an hour later if they don't book.
      await enqueueQuoteContactFollowUp(env.TRACKING_STORE, details).catch((error) =>
        console.error("Quote follow-up enqueue failed", error),
      );
    }
    if (!notify.emailed && kind === "quote" && !body.skipEmail && !created) {
      try {
        await recordQuoteLeadDeduped(env);
      } catch (error) {
        console.error("Quote lead dedupe counter failed", error);
      }
    }
  } catch (error) {
    console.error("Quote lead notification failed", error);
  }

  return json(
    {
      ok: true,
      emailed,
      recorded,
      contactEmailed,
      deduplicated: !created,
      ...(quoteLeadsTotal !== null ? { quoteLeadsTotal } : {}),
    },
    200,
    origin,
  );
}

async function handleBookingRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  let body: BookingRequestBody;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const customerName = body.customerName?.trim() ?? "";
  const message = body.message?.trim() ?? "";
  const shouldSendEmail = body.sendEmail !== false;

  const bookingPricing = body.booking ? await loadOwnerPricingOrDefault(env) : null;
  const requestValidation = validateUnpaidBookingRequest({
    customerName,
    message,
    booking: (body.booking as unknown as Record<string, unknown> | undefined) ?? null,
    tour: (body.tour as unknown as Record<string, unknown> | undefined) ?? null,
    publicMinibusEnabled: bookingPricing?.minibus.publicEnabled === true,
    deferFlightNumbers: Boolean(bookingPricing && body.booking &&
      publicVehicleRequiresPersonalQuote(
        body.booking.vehicle,
        bookingPricing,
        false,
        Number.isFinite(Number((body.booking as { routeDistanceKm?: unknown }).routeDistanceKm))
          ? Number((body.booking as { routeDistanceKm?: unknown }).routeDistanceKm) * 0.621371
          : null,
      )),
  });
  if (!requestValidation.ok) {
    return json({ error: requestValidation.error }, 400, origin);
  }

  const quoteTxnForDuplicate = String(
    (body.booking as { quoteTransactionId?: unknown } | undefined)?.quoteTransactionId ?? "",
  ).trim();
  if (
    body.booking &&
    isQuoteTransactionId(quoteTxnForDuplicate) &&
    bookingJobStoreConfigured(env.TRACKING_STORE)
  ) {
    const storedReference = await env.TRACKING_STORE.get(
      bookingRequestQuoteTxnKey(quoteTxnForDuplicate),
    );
    const existingReference = existingRequestReferenceForQuote({
      quoteTransactionId: quoteTxnForDuplicate,
      storedReference,
    });
    if (existingReference) {
      return json(
        {
          ok: true,
          bookingReference: existingReference,
          bookingSaved: true,
          emailSent: true,
          deduplicated: true,
          calendarLogged: false,
          calendarEvents: 0,
        },
        200,
        origin,
      );
    }
  }

  let bookingReference: string | null = null;
  try {
    bookingReference = await allocateBookingReference(env);
  } catch (error) {
    console.error("Booking reference allocation failed", error);
  }

  // Calendar is created only after the owner marks the booking as paid.
  let bookingJobId: string | undefined;
  let bookingJobTripDate = "";
  let bookingSaved = false;
  if (
    bookingReference &&
    body.booking &&
    bookingJobStoreConfigured(env.TRACKING_STORE)
  ) {
    try {
      const kind =
        typeof body.booking.estimatedPrice === "string" && body.booking.estimatedPrice.trim()
          ? "booking-request"
          : "vehicle-enquiry";
      // Prefer vehicle-enquiry when executive/minibus style messages are used
      const enquiryKind =
        /enquire about booking|enquiry only|Please send me a quote/i.test(message)
          ? "vehicle-enquiry"
          : kind;
      const job = await createBookingJobFromSubmission(env.TRACKING_STORE, {
        bookingReference,
        kind: enquiryKind,
        booking: body.booking as unknown as Record<string, unknown>,
        message,
      });
      bookingJobId = job?.id;
      bookingJobTripDate = job?.tripDate ?? "";
      bookingSaved = Boolean(job?.id);
    } catch (error) {
      console.error("Failed to create booking job", error);
    }
  }

  if (body.booking && bookingJobStoreConfigured(env.TRACKING_STORE) && !bookingSaved) {
    return json(
      { error: "We couldn’t save your request. Please try again." },
      502,
      origin,
    );
  }

  if (
    bookingSaved &&
    bookingReference &&
    isQuoteTransactionId(quoteTxnForDuplicate) &&
    bookingJobStoreConfigured(env.TRACKING_STORE)
  ) {
    try {
      await env.TRACKING_STORE.put(
        bookingRequestQuoteTxnKey(quoteTxnForDuplicate),
        bookingReference,
        { expirationTtl: 60 * 60 * 24 * 90 },
      );
    } catch (error) {
      console.error("Failed to store request duplicate key", error);
    }
  }

  let emailSent = false;
  if (shouldSendEmail) {
    try {
      const priceUrl = bookingJobId
        ? await ownerRequestPriceUrl(env, { id: bookingJobId, tripDate: bookingJobTripDate }).catch(() => null)
        : null;
      await sendBookingEmail(
        env,
        customerName,
        message,
        bookingReference,
        body.booking?.attribution,
        priceUrl,
        body.booking ? { value: body.acquisitionSource } : undefined,
      );
      emailSent = true;
    } catch (error) {
      // A persisted request is still accepted: tell the browser to use its email
      // fallback without encouraging a second database submission.
      console.error("Booking email failed", error);
      if (!bookingSaved) {
        const detail = error instanceof Error ? error.message : "Unknown email error";
        return json(
          {
            error: "Failed to save and email booking",
            detail,
            web3formsConfigured: Boolean(env.WEB3FORMS_ACCESS_KEY?.trim()),
          },
          502,
          origin,
        );
      }
    }
  }

  try {
    const txn = String(
      (body.booking as { quoteTransactionId?: unknown } | undefined)?.quoteTransactionId ?? "",
    ).trim();
    if (
      txn &&
      bookingReference &&
      quoteSessionStoreConfigured(env.TRACKING_STORE)
    ) {
      const booking = (body.booking ?? {}) as Record<string, unknown>;
      await markQuoteSessionBookedInStore(env.TRACKING_STORE, {
        quoteTransactionId: txn,
        bookingReference,
        fallback: {
          pickupLabel: String(booking.pickupLabel ?? ""),
          dropoffLabel: String(booking.dropoffLabel ?? ""),
          airportCode: String(booking.airportCode ?? "") || null,
          journeyDirection: String(booking.tripLabel ?? ""),
          returnJourney: Boolean(booking.returnJourney),
          passengers: Number(booking.passengers) || undefined,
          suitcases: Number(booking.suitcases) || undefined,
          vehicle: String(booking.vehicle ?? ""),
          estimatedPriceLabel:
            typeof booking.estimatedPrice === "string" ? booking.estimatedPrice : undefined,
          totalGbp:
            typeof booking.finalAmountPayableGbp === "number"
              ? booking.finalAmountPayableGbp
              : parseGbpAmount(booking.estimatedPrice),
          airportAccessFeeGbp:
            typeof booking.airportAccessChargeGbp === "number"
              ? booking.airportAccessChargeGbp
              : undefined,
          source: "website",
        },
      });
    }
  } catch (error) {
    console.error("Quote session booked mark failed", error);
  }

  // The review line's choice, carried inside the booking (never blocks or fails the booking).
  await recordBookingReviewNotice(env, {
    email: body.booking?.customerEmail ?? body.tour?.customerEmail,
    mobile: body.booking?.mobileNumber ?? body.tour?.mobileNumber,
    notice: body.booking?.reviewNotice ?? body.tour?.reviewNotice,
  }).catch(() => undefined);
  await maybeRecordMarketingFromPayload(env.TRACKING_STORE, {
    email: body.booking?.customerEmail ?? body.tour?.customerEmail,
    name: customerName,
    source: body.tour ? "tour-enquiry" : "booking-request",
    marketingOptIn:
      body.booking?.marketingOptIn === true || body.tour?.marketingOptIn === true,
    marketingOptInAt: body.booking?.marketingOptInAt ?? body.tour?.marketingOptInAt,
    marketingConsentVersion:
      body.booking?.marketingConsentVersion ?? body.tour?.marketingConsentVersion,
  });

  return json(
    {
      ok: true,
      bookingReference: bookingReference ?? undefined,
      bookingJobId,
      bookingSaved,
      emailSent,
      calendarLogged: false,
      calendarEvents: 0,
    },
    200,
    origin,
  );
}

async function handleEmailStatusRequest(
  env: Env,
  origin: string | null,
): Promise<Response> {
  const resendConfigured = Boolean(env.RESEND_API_KEY?.trim());
  const cloudflareEmailConfigured = Boolean(env.EMAIL);
  const web3formsConfigured = Boolean(env.WEB3FORMS_ACCESS_KEY?.trim());
  const preferredCustomerProviders = [
    ...(resendConfigured ? ["resend"] : []),
    ...(cloudflareEmailConfigured ? ["cloudflare-email"] : []),
    ...(web3formsConfigured ? ["web3forms"] : []),
    "mailchannels",
  ];

  return json(
    {
      configured: resendConfigured || cloudflareEmailConfigured || web3formsConfigured,
      resendConfigured,
      cloudflareEmailConfigured,
      web3formsConfigured,
      mailchannelsAvailable: true,
      fromEmail: env.BOOKING_FROM_EMAIL?.trim() || DEFAULT_BOOKING_EMAIL,
      ownerInbox: ownerInbox(env),
      preferredCustomerProviders,
      message: resendConfigured
        ? "Resend is configured for branded customer invoices."
        : cloudflareEmailConfigured
          ? "Cloudflare Email is configured; add RESEND_API_KEY for preferred Resend delivery."
          : web3formsConfigured
            ? "Only Web3Forms/MailChannels fallbacks are available — add RESEND_API_KEY for reliable customer invoices."
            : "No primary email provider configured — set RESEND_API_KEY (recommended) or onboard Cloudflare Email.",
    },
    200,
    origin,
  );
}

async function handlePaymentStatusRequest(
  env: Env,
  origin: string | null,
): Promise<Response> {
  const sumUpConfigured = Boolean(env.SUMUP_API_KEY?.trim() && env.SUMUP_MERCHANT_CODE?.trim());
  const pendingStore = pendingCheckoutStoreConfigured(env.TRACKING_STORE);
  const paidStore = Boolean(env.TRACKING_STORE);

  return json(
    {
      sumUpConfigured,
      pendingCheckoutStore: pendingStore,
      paidBookingStore: paidStore,
      webhookPath: "/payments/webhook",
      confirmPath: "/payments/confirm",
      createPath: "/payments",
      message: sumUpConfigured
        ? "SumUp hosted checkout is configured on this Worker."
        : "SumUp is not configured — set SUMUP_API_KEY and SUMUP_MERCHANT_CODE Worker secrets.",
    },
    200,
    origin,
  );
}

async function handleCalendarStatusRequest(
  env: Env,
  origin: string | null,
): Promise<Response> {
  const calendarId = env.GOOGLE_CALENDAR_ID?.trim() ?? "";
  const serviceAccountJson = env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() ?? "";

  if (!calendarId || !serviceAccountJson) {
    return json(
      {
        connected: false,
        configured: false,
        calendarId: calendarId || null,
        reason: "missing_secrets",
        message:
          "Google Calendar secrets are not set on the worker. Add GOOGLE_CALENDAR_ID and GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON.",
      },
      200,
      origin,
    );
  }

  try {
    const serviceAccount = parseServiceAccountJson(serviceAccountJson);
    await getGoogleAccessToken(serviceAccount);

    return json(
      {
        connected: true,
        configured: true,
        calendarId,
        serviceAccountEmail: serviceAccount.client_email,
        message: `Calendar API authentication succeeded for ${calendarId}.`,
      },
      200,
      origin,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown calendar error";
    const trimmed = serviceAccountJson.trim();
    return json(
      {
        connected: false,
        configured: true,
        calendarId,
        reason: "auth_failed",
        detail,
        secretLength: trimmed.length,
        secretStartsWithBrace: trimmed.startsWith("{"),
        secretContainsClientEmail: trimmed.includes("client_email"),
        secretContainsPrivateKey: trimmed.includes("private_key"),
        message:
          "Calendar secrets are set but authentication failed. Check the service account JSON key.",
      },
      200,
      origin,
    );
  }
}

async function blockedCustomerSmartAvailabilityResponse(
  request: Request,
  env: Env,
  origin: string | null,
  booking:
    | {
        pickupLabel?: string | null;
        dropoffLabel?: string | null;
        tripDate?: string | null;
        tripTime?: string | null;
        returnJourney?: boolean | null;
        returnDate?: string | null;
        returnTime?: string | null;
        vehicle?: string | null;
        airportCode?: string | null;
        isFromAirport?: boolean | null;
        journeyDuration?: string | null;
        routeDurationMinutes?: number | null;
        pickupLat?: number | null;
        pickupLng?: number | null;
        dropoffLat?: number | null;
        dropoffLng?: number | null;
        isRefundTest?: boolean | null;
      }
    | null
    | undefined,
  /** Early reuse check only; the unconditional fresh-checkout gate still applies if reuse fails. */
  reuseExistingApprovedPage = false,
): Promise<Response | null> {
  if (!booking || !env.TRACKING_STORE) return null;
  const availabilityGate = await enforceCustomerSmartAvailabilityGate({
    store: env.TRACKING_STORE,
    positioningEnv: reuseExistingApprovedPage ? undefined : env,
    origin,
    previewRequested: customerSmartAvailabilityPreviewRequested(request),
    previewWorkerEnforce: env.CUSTOMER_SMART_AVAILABILITY_PREVIEW_ENFORCE === "1",
    booking,
  });
  if (!availabilityGate.blocked) return null;
  // Minibus conflicts stay hard blocks, including inside the 7-Seater notice window.
  const availabilityResource = availabilityResourceForVehicle(booking.vehicle);
  if (availabilityGate.reason !== "dublin_positioning" && availabilityResource !== "minibus" && availabilityResource !== "executive") {
    const settings = await getBookingSettings(env.TRACKING_STORE);
    if (
      booking.tripDate &&
      booking.tripTime &&
      isWithinMinimumBookingNotice(
        String(booking.tripDate),
        String(booking.tripTime),
        undefined,
        settings.minimumBookingNoticeHours,
      )
    ) {
      return null;
    }
  }
  return json(
    {
      error: availabilityGate.customerMessage,
      code: "smart_availability_unavailable",
      available: false,
      whatsappAvailable: true,
    },
    409,
    origin,
  );
}

async function blockedOwnerNoAvailabilityResponse(
  env: Env,
  origin: string | null,
  booking:
    | {
        tripDate?: string | null;
        tripTime?: string | null;
        returnJourney?: boolean | null;
        returnDate?: string | null;
        returnTime?: string | null;
        routeDurationMinutes?: number | null;
        journeyDuration?: string | null;
        vehicle?: string | null;
      }
    | null
    | undefined,
): Promise<Response | null> {
  if (!booking || !env.TRACKING_STORE) return null;
  const closed = await evaluateOwnerNoAvailabilityFromStore(env.TRACKING_STORE, booking);
  if (!closed.blocked) return null;
  return json(
    {
      error: closed.customerMessage || OWNER_NO_AVAILABILITY_MESSAGE,
      code: OWNER_NO_AVAILABILITY_CODE,
      available: false,
      ownerAvailability: closed,
    },
    409,
    origin,
  );
}

/** Availability is always checked before a payment page or card hold is made, so nothing has been taken here. */
async function handlePaymentRequest(request: Request, env: Env, ...rest: [origin: string | null, ctx?: ExecutionContext, timing?: Record<string, number>]): Promise<Response> {
  try {
    return await preparePaymentRequest(request, env.TRACKING_STORE ? { ...env, TRACKING_STORE: paymentStore(env.TRACKING_STORE) } : env, ...rest);
  } catch (error) {
    if (error instanceof AvailabilityUnknownError) return json(AVAILABILITY_UNKNOWN_BODY, 409, rest[0]);
    throw error;
  }
}

async function preparePaymentRequest(
  request: Request,
  env: Env,
  origin: string | null,
  ctx?: ExecutionContext,
  timing: Record<string, number> = {},
): Promise<Response> {
  const preparationStarted = performance.now();
  const apiKey = env.SUMUP_API_KEY?.trim() ?? "";
  const merchantCode = env.SUMUP_MERCHANT_CODE?.trim() ?? "";

  if (!stripePaymentsActive(env) && (!apiKey || !merchantCode)) {
    return json({ error: "SumUp payment is not configured" }, 503, origin);
  }

  let body: Record<string, unknown>;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const shortNoticeToken = String(body.shortNoticeToken ?? "").trim();
  const a2aQuoteToken = String(body.a2aQuoteToken ?? "").trim();
  const personalQuoteCodeRaw = String(body.personalQuoteCode ?? "").trim();
  const quickQuoteIdRaw = String(body.quickQuoteId ?? "").trim();
  const savedQuoteTokenRaw = String(body.savedQuoteToken ?? "").trim();
  let amount = Number(body.amount);
  // Smart Journey (Stage 2c): set only when the customer chose a valid Smart Journey fare.
  let smartJourneyCheckout: Extract<SjCheckoutDecision, { ok: true }> | null = null;
  /** Client-reported website fare for audit only — never used as SumUp amount when a quote applies. */
  const clientStandardWebsiteAmount = Number(body.standardWebsiteAmount);
  const description = String(body.description ?? "").trim();
  const redirectUrl = canonicalizeBookingConfirmedRedirectUrl(
    String(body.redirectUrl ?? "").trim(),
  );
  if (body.meetGreetSelected != null && typeof body.meetGreetSelected !== "boolean") {
    return json({ error: "Invalid Meet & Greet selection" }, 400, origin);
  }
  const optionalMeetGreetSelected = body.meetGreetSelected === true;
  // Fixed-price payment links retain their agreed services; this extra is offered in the website booking form.
  if (optionalMeetGreetSelected && (shortNoticeToken || a2aQuoteToken || personalQuoteCodeRaw || quickQuoteIdRaw || savedQuoteTokenRaw)) {
    return json({ error: "Meet & Greet must be arranged separately for an existing fixed-price payment link." }, 400, origin);
  }
  let booking = parsePaidBookingDetails(body);
  // The review line's choice travels with the booking (read from the raw booking, not the paid-booking
  // record), so a "No thanks" is kept even if the page's own background save failed. Never blocks or
  // fails the checkout: queued and retried if the review store is busy.
  const reviewNoticeChoice = (body.booking as Record<string, unknown> | undefined)?.reviewNotice;
  if (booking && reviewNoticeChoice) {
    await recordBookingReviewNotice(env, { email: booking.customerEmail, mobile: booking.mobileNumber, notice: reviewNoticeChoice }).catch(() => undefined);
  }
  if (booking) {
    // Only the server may attach the charged optional-service snapshot.
    delete booking.meetGreetFeeGbp;
    booking = applyPublicFivePlusLuggage(booking);
    if (isFivePlusLuggage(booking.suitcases, { suitcasesExact: booking.suitcasesExact })) {
      booking = {
        ...booking,
        suitcasesExact: false,
        vehicle: MINIBUS_VEHICLE,
      };
    }
  }
  let shortNoticeReference: string | undefined;
  /** Set only after the payment window still allows a new short-notice checkout. */
  let shortNoticeCheckoutAdmittedAt: string | undefined;
  let strictShortNoticePayment = false;
  let a2aQuoteReference: string | undefined;
  let personalQuoteCode: string | undefined;
  let singleUsePersonalQuote = false;
  let quickQuoteId: string | undefined;
  let savedQuoteToken: string | undefined;
  let savedQuoteReference: string | undefined;
  let standardWebsiteAmount: number | undefined;
  let personalQuotedAmount: number | undefined;
  const returnOfferToken = String(body.returnOfferToken ?? "").trim() || undefined;
  let returnOfferOriginalPaymentReference: string | undefined;
  // Email promo code (open website bookings only). Terms, eligibility and the discount are
  // all decided here on the server; the browser only names the code it wants to use.
  const promoCodeRaw = String(body.promoCode ?? "").trim();
  const promoCodeRequested = promoCodeRaw ? normalizePromoCode(promoCodeRaw) : "";
  if (promoCodeRaw && !promoCodeRequested) {
    return json({ error: promoRejectMessage("not_found"), code: "promo_rejected", promoReason: "not_found" }, 409, origin);
  }
  if (
    promoCodeRequested &&
    (shortNoticeToken || a2aQuoteToken || personalQuoteCodeRaw || quickQuoteIdRaw || savedQuoteTokenRaw || returnOfferToken)
  ) {
    return json(
      {
        error: promoRejectMessage(returnOfferToken ? "not_combinable" : "not_eligible_booking"),
        code: "promo_rejected",
        promoReason: returnOfferToken ? "not_combinable" : "not_eligible_booking",
      },
      409,
      origin,
    );
  }
  /** A quotation carrying a 10% offer (#1407): held just before a payment page or request is made. */
  let offerQuote: QuickQuoteRecord | null = null;
  let offerHold: OfferCheckout | null = null;
  let closedOfferCheckoutId: string | undefined;
  /** Set once the code is checked and held for this checkout (see reservePromoForCheckout). */
  let promoReservation: { code: string; key: string } | null = null;
  let promoTerms: PromoTerms | null = null;
  let promoEmailHashForBooking = "";
  let emptyRunAppliedToFare = false;
  /** Stored on the booking when it is paid at an Empty Run special price (owner records). */
  let emptyRunBookingFields: EmptyRunBookingFields = {};
  /** Set when a quoted special price could not be honoured, so the price-change message says why. */
  let emptyRunPriceEnded: Extract<EmptyRunRecheck, { status: "ended" }> | null = null;
  let depositSnapshot: DepositCashSnapshot | undefined;
  let cardBalanceSnapshot:
    | { totalFare: number; depositGbp: number; balanceGbp: number; percentUsed: number }
    | undefined;

  // Approved short-notice pay: amount + journey locked server-side (ignore client fare).
  if (shortNoticeToken) {
    if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
      return json(
        { error: "Booking store is not configured — cannot start a paid checkout safely" },
        503,
        origin,
      );
    }
    const resolved = await resolveShortNoticeForPayment(
      env.TRACKING_STORE,
      shortNoticeToken,
      new Date(),
      env,
    );
    if ("error" in resolved) {
      return json({ error: resolved.error }, resolved.status, origin);
    }
    const record = resolved.record;
    strictShortNoticePayment = Boolean(record.cardHoldRequired);
    if (record.cardHoldRequired && !env.QUOTE_LEAD_COORDINATOR) {
      return json({ error: "Payment coordination is temporarily unavailable. Please try again." }, 503, origin);
    }
    shortNoticeCheckoutAdmittedAt = new Date().toISOString();
    amount = Math.round((record.approvedAmount ?? record.amount) * 100) / 100;
    booking = record.booking;
    shortNoticeReference = record.reference;
    if (record.personalQuoteCode) {
      personalQuoteCode = normalizePersonalQuoteCode(record.personalQuoteCode);
      personalQuotedAmount = amount;
    }
    if (typeof record.standardWebsiteAmount === "number") {
      standardWebsiteAmount = record.standardWebsiteAmount;
    }

    const shortNoticeClosed = await blockedOwnerNoAvailabilityResponse(env, origin, booking);
    if (shortNoticeClosed) return shortNoticeClosed;
    const shortNoticeBlocked = await blockedCustomerSmartAvailabilityResponse(
      request,
      env,
      origin,
      booking,
      Boolean(record.checkoutId && record.paymentUrl), // existing locked page only; fresh checkout is rechecked below
    );
    if (shortNoticeBlocked) return shortNoticeBlocked;

    // Reuse an unpaid checkout when possible (blocks duplicate SumUp sessions).
    if (record.checkoutId && record.paymentUrl) {
      try {
        const existingCheckout = await getSumUpCheckout(apiKey, record.checkoutId);
        if (isSumUpCheckoutPaid(existingCheckout)) {
          return json({ error: "This booking is already paid." }, 409, origin);
        }
        return json(
          {
            ok: true,
            paymentUrl: record.paymentUrl,
            checkoutId: record.checkoutId,
            checkoutReference: record.checkoutReference,
            shortNoticeReference: record.reference,
          },
          200,
          origin,
        );
      } catch {
        // Fall through and create a fresh checkout.
      }
    }
  } else if (a2aQuoteToken) {
    // Approved A2A personalised quote: amount + journey locked; reject if expired.
    if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
      return json(
        { error: "Booking store is not configured — cannot start a paid checkout safely" },
        503,
        origin,
      );
    }
    const resolved = await resolveA2aQuoteForPayment(env.TRACKING_STORE, a2aQuoteToken);
    if ("error" in resolved) {
      return json({ error: resolved.error }, resolved.status, origin);
    }
    const record = resolved.record;
    const capacityError = businessClassPassengerLimitError(record.booking.vehicle, record.booking.passengers);
    if (capacityError) return json({ error: capacityError }, 400, origin);
    amount = Math.round((record.quotedPrice ?? 0) * 100) / 100;
    const completed = completeApprovedQuoteFlights(record.booking, body.quoteFlightDetails);
    if (!completed.ok) {
      return json({ error: completed.error, code: "invalid_flight_number" }, 400, origin);
    }
    booking = completed.booking;
    a2aQuoteReference = record.reference;

    const a2aClosed = await blockedOwnerNoAvailabilityResponse(env, origin, booking);
    if (a2aClosed) return a2aClosed;
    const a2aBlocked = await blockedCustomerSmartAvailabilityResponse(
      request,
      env,
      origin,
      booking,
    );
    if (a2aBlocked) return a2aBlocked;

    if (record.checkoutId && record.paymentUrl) {
      try {
        const existingCheckout = await getSumUpCheckout(apiKey, record.checkoutId);
        if (isSumUpCheckoutPaid(existingCheckout)) {
          return json({ error: "This quote has already been paid." }, 409, origin);
        }
        // An existing checkout must carry the completed details too, otherwise
        // confirmation/driver notifications would retain the original blanks.
        await savePendingCheckout(env.TRACKING_STORE, {
          checkoutId: record.checkoutId,
          checkoutReference: record.checkoutReference || record.reference,
          amount,
          booking,
          createdAt: record.quoteApprovedAt || new Date().toISOString(),
          a2aQuoteToken,
          a2aQuoteReference: record.reference,
        });
        await saveA2aQuoteRequest(env.TRACKING_STORE, { ...record, booking, updatedAt: new Date().toISOString() });
        return json(
          {
            ok: true,
            paymentUrl: record.paymentUrl,
            checkoutId: record.checkoutId,
            checkoutReference: record.checkoutReference,
            a2aQuoteReference: record.reference,
          },
          200,
          origin,
        );
      } catch {
        // Fall through and create a fresh checkout.
      }
    }
  } else if (personalQuoteCodeRaw) {
    // Personal quote: authorised amount from KV only — ignore client amount.
    if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
      return json(
        { error: "Booking store is not configured — cannot start a paid checkout safely" },
        503,
        origin,
      );
    }
    const customerExpressSelected = parseCustomerExpressDropOffSelected(
      body.expressDropOffSelected ?? booking?.expressDropOffSelected,
      true,
    );
    const resolved = await resolvePersonalQuoteForPayment(
      env.TRACKING_STORE,
      personalQuoteCodeRaw,
      {
        returnJourney: Boolean(booking?.returnJourney),
        expressDropOffSelected: customerExpressSelected,
        // Live-priced quotes re-price the customer's final choices with the
        // public quote tool (server-resolved route), then apply the discount.
        ...(booking
          ? {
              liveBooking: {
                pickupLabel: booking.pickupLabel,
                dropoffLabel: booking.dropoffLabel,
                pickupPlaceId: String(body.pickupPlaceId ?? "").trim() || null,
                dropoffPlaceId: String(body.dropoffPlaceId ?? "").trim() || null,
                passengers: Number(booking.passengers),
                suitcases: Number(booking.suitcases),
                vehicle: String(booking.vehicle ?? ""),
                tripDate: booking.tripDate,
                tripTime: booking.tripTime,
                returnDate: booking.returnDate,
                returnTime: booking.returnTime,
              },
            }
          : {}),
        pricingEnv: env,
      },
    );
    if (!resolved.ok) {
      return json({ error: resolved.error }, resolved.status, origin);
    }
    // Live-priced quotes: never charge a different amount from the one the
    // customer accepted on their link. A changed price asks them to refresh.
    if (typeof resolved.websiteTransferGbp === "number") {
      const accepted = Number(body.amount);
      if (!Number.isFinite(accepted) || Math.abs(accepted - resolved.amount) > 0.5) {
        return json(
          { error: "Your price has been updated. Please refresh the page to see the latest price.", code: "quote_refresh_required" },
          409,
          origin,
        );
      }
      standardWebsiteAmount = resolved.websiteTransferGbp;
    }
    // Audit only — never use client standardWebsiteAmount for SumUp amount.
    if (typeof resolved.websiteTransferGbp === "number") {
      // Set above from the live re-price.
    } else if (typeof resolved.record.standardWebsiteAmount === "number") {
      standardWebsiteAmount = resolved.record.standardWebsiteAmount;
    } else if (
      Number.isFinite(clientStandardWebsiteAmount) &&
      clientStandardWebsiteAmount >= 1 &&
      clientStandardWebsiteAmount <= 5000
    ) {
      standardWebsiteAmount = Math.round(clientStandardWebsiteAmount * 100) / 100;
    }
    personalQuoteCode = resolved.record.code;
    singleUsePersonalQuote = resolved.record.singleUse;
    if (resolved.record.singleUse) {
      // Also protect against a short-notice request on an earlier deployed version
      // which did not use the quote-code coordinator. A released original is not active.
      // New strict requests already own the exact single-use payment operation.
      // Only old-generation records need this compatibility lookup; an unrelated
      // strict request's coordinator outage must not block an ordinary quote.
      const open = await listOpenShortNoticeBookings(env.TRACKING_STORE, env.QUOTE_LEAD_COORDINATOR ? { legacyOnly: true } : {});
      if (open.some((record) => record.personalQuoteCode === personalQuoteCode)) {
        return json({ error: personalQuoteCustomerError("reserved") }, 409, origin);
      }
    }
    personalQuotedAmount = resolved.amount;
    amount = resolved.amount;
    // A live-priced personal quote is priced again at this moment, so an Empty Run special
    // price in it is current. Keep the owner's record of it (Phase 0); the price is unchanged.
    if (resolved.emptyRun) {
      emptyRunBookingFields = buildEmptyRunBookingFields({
        normalAmountGbp: resolved.emptyRun.normalAmountGbp,
        discountedAmountGbp: resolved.emptyRun.discountedAmountGbp,
        channel: "personal_quote",
      });
    }
    // Customer’s final Express choice (re-resolved server-side) — never trust client fee.
    if (booking) {
      booking = {
        ...booking,
        expressDropOffSelected: resolved.expressDropOffSelected,
        expressDropOffFee: resolved.expressDropOffFee,
        expressDropOffAirport: resolved.expressDropOffAirport,
        ...emptyRunBookingFields,
      };
    }
  } else if (quickQuoteIdRaw) {
    // Quick Quote: fixed fare from KV; recalculate to block price/journey tampering.
    if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
      return json(
        { error: "Booking store is not configured — cannot start a paid checkout safely" },
        503,
        origin,
      );
    }
    const qid = normalizeQuickQuoteId(quickQuoteIdRaw);
    let record = await getQuickQuote(env.TRACKING_STORE, qid);
    if (!record) {
      return json({ error: "This quote link is invalid or no longer available." }, 404, origin);
    }
    if (record.status === "paid") {
      return json({ error: "This quote has already been paid." }, 409, origin);
    }
    if (isQuickQuoteExpired(record) || record.status === "expired" || record.status === "cancelled") {
      return json(
        record.promotionalOffer
          ? (await endedOfferReply(env, record)) ?? { error: OFFER_ENDED_MESSAGE }
          : { error: "This quote link has expired. Please contact My Airport Taxi NI for a new quote." },
        410,
        origin,
      );
    }
    if (!booking) {
      return json({ error: "Missing customer booking details for this quote." }, 400, origin);
    }
    if (record.promotionalOffer) {
      const allowed = await checkOfferForPayment(env, record, booking);
      if (!allowed.ok) return json({ error: allowed.error, code: allowed.code }, allowed.status, origin);
    }
    const qqVehicleChoice = parseQuickQuoteVehicleChoice(
      record.journey.vehicleChoice ?? record.journey.vehicleType,
    );
    const qqMaxPax = quickQuoteMaxPassengersForVehicle(qqVehicleChoice);
    if (booking.passengers > qqMaxPax) {
      return json(
        {
          error: `Online booking is limited to ${qqMaxPax} passengers. Please contact My Airport Taxi NI.`,
        },
        400,
        origin,
      );
    }
    if (booking.returnJourney && (!booking.returnDate?.trim() || !booking.returnTime?.trim())) {
      return json(
        { error: "Return journeys require both return date and return time." },
        400,
        origin,
      );
    }

    // A changed date/time must be re-priced first (POST /quick-quotes/reschedule): the
    // stored fare is only valid for the stored pickup time (night/weekend surcharges).
    {
      const requested = parseQuickQuoteSchedule(
        {
          outboundDate: booking.tripDate || record.journey.outboundDate,
          outboundTime: booking.tripTime || record.journey.outboundTime,
          returnDate: booking.returnDate || record.journey.returnDate,
          returnTime: booking.returnTime || record.journey.returnTime,
        },
        Boolean(record.journey.returnJourney),
      );
      if (!("error" in requested) && quickQuoteScheduleChanged(record.journey, requested)) {
        return json(
          {
            error: "The price needs updating for your new pickup time. Please check the updated price and try again.",
            code: "quick_quote_reschedule_required",
          },
          409,
          origin,
        );
      }
    }

    // Empty Run special price (Phase 0 safety fix): a stored special price is charged only
    // while the empty journey behind it still exists. If it has ended, the quote is re-priced
    // by the public quote tool, nothing is charged in this request, and the customer is shown
    // the new price to agree to. Quotes without a special price are not touched.
    {
      const specialPrice = await refreshQuickQuoteSpecialPrice(record, { ...env, TRACKING_STORE: env.TRACKING_STORE });
      if (specialPrice.outcome === "unverified") {
        // Never charge a special price that could not be checked.
        return json({ error: QUOTE_RECEIPT_REFRESH_MESSAGE, code: "quote_refresh_required" }, 409, origin);
      }
      if (specialPrice.outcome === "repriced") {
        await saveQuickQuote(env.TRACKING_STORE, specialPrice.record);
        const shown = Number(body.amount);
        const totalNow = resolveQuickQuoteCheckoutAmount(
          specialPrice.record,
          parseCustomerExpressDropOffSelected(
            body.expressDropOffSelected ?? booking?.expressDropOffSelected,
            specialPrice.record.journey.expressDropOffSelected !== false,
          ),
        ).totalGbp;
        return json(
          {
            error: emptyRunPriceEndedMessage(
              Number.isFinite(shown) && shown >= 1 ? shown : specialPrice.previousAmount,
              totalNow,
            ),
            code: "quick_quote_price_updated",
            quote: toQuickQuotePublicSummary(specialPrice.record),
          },
          409,
          origin,
        );
      }
      if (specialPrice.outcome === "valid") {
        if (specialPrice.save) await saveQuickQuote(env.TRACKING_STORE, specialPrice.record);
        record = specialPrice.record;
        if (record.emptyRun) {
          emptyRunBookingFields = buildEmptyRunBookingFields({
            normalAmountGbp: record.emptyRun.normalAmountGbp,
            discountedAmountGbp: record.emptyRun.discountedAmountGbp,
            sourceBookingId: specialPrice.sourceBookingId,
            direction: specialPrice.direction,
            channel: "quote_link",
          });
        }
      }
    }

    // Prefer locked journey from KV for fare; customer contact comes from booking.
    const j = record.journey;

    // A link priced automatically before #1451 is paid online only when the server knows both ends are on the island.
    // One exception, because the customer already has the price: a full Irish postcode in the address. It is not proof
    // of where the journey goes. It covers only links made before AUTOMATIC_LINK_EXCEPTION_ENDS, never a new one.
    // Stored positions came from a browser, so they can only count against it. Otherwise
    // the customer is asked to contact us. No lookup is made and nothing is cancelled. A price the owner set himself
    // is his decision and stays payable.
    if (record.pricingSource === "website-pricing-engine" && !record.serviceAreaChecked) {
      const route = j.diaryRoute;
      const sentBefore1451 = Date.parse(record.createdAt) < Date.parse(AUTOMATIC_LINK_EXCEPTION_ENDS);
      const ends = [[j.pickupAddress, route?.pickupLat, route?.pickupLng], [j.dropoffAddress, route?.dropoffLat, route?.dropoffLng]] as const;
      const known = ends.map(([address, lat, lng]) => {
        const evidence = serviceAreaEvidence({ address, claimed: typeof lat === "number" && typeof lng === "number" ? { lat, lng } : null });
        return evidence === "unknown" && sentBefore1451 && addressHasIrishPostcode(address) ? "island" : evidence;
      });
      if (known.includes("outside")) return json({ error: OUTSIDE_SERVICE_AREA_MESSAGE, code: OUTSIDE_SERVICE_AREA_REASON }, 409, origin);
      if (known.includes("unknown")) return json({ error: QUOTE_LINK_CONFIRMATION_MESSAGE, code: ADDRESS_CONFIRMATION_REASON }, 409, origin);
    }

    // Quick Quotes are owner-approved and stored in KV. Use the stored base fare for
    // both website-priced and manual quotes — do not re-run the website engine here
    // (route-less recalculation can return no_fare for valid long-distance links).
    const expectedCalculated = quickQuoteCalculatedAmount(record);
    if (!isApprovedQuickQuoteStoredFare(expectedCalculated)) {
      return json(
        { error: "Quote amount is invalid. Please create a new quote." },
        400,
        origin,
      );
    }

    // Customer Express choice only — fee/total recomputed from journey + selection.
    // Never trust a customer-supplied amount or Express fee.
    // Quoted with the owner's "always include" switch on: the access charge cannot be removed.
    // A 10% offer is one exact price, so its access choice is the one it was issued with (#1407).
    const customerExpressSelected = j.terminalAccessIncluded === true || parseCustomerExpressDropOffSelected(
      record.promotionalOffer ? j.expressDropOffSelected === true : body.expressDropOffSelected ?? booking?.expressDropOffSelected,
      j.expressDropOffSelected !== false,
    );
    const checkoutPricing = resolveQuickQuoteCheckoutAmount(record, customerExpressSelected);
    const nextQuotedAmount = checkoutPricing.totalGbp;
    const expressChanged =
      checkoutPricing.persisted.expressDropOffSelected !==
        Boolean(j.expressDropOffSelected) ||
      checkoutPricing.persisted.expressDropOffFee !==
        Number(j.expressDropOffFee ?? 0) ||
      !quickQuoteAmountsEqual(nextQuotedAmount, record.quotedAmount);

    // A special price on this quote ended earlier and the fare was updated. The customer's
    // amount still never sets the charge. Here it only shows whether their page displays the
    // updated price: if it does not, nothing is charged and they are shown the change.
    if (record.specialPriceEnded) {
      const shown = Number(body.amount);
      if (!Number.isFinite(shown) || !quickQuoteAmountsEqual(shown, nextQuotedAmount)) {
        return json(
          {
            error: emptyRunPriceEndedMessage(
              Number.isFinite(shown) && shown >= 1 ? shown : record.specialPriceEnded.previousAmount,
              nextQuotedAmount,
            ),
            code: "quick_quote_price_updated",
            quote: toQuickQuotePublicSummary(record),
          },
          409,
          origin,
        );
      }
    }

    if (expressChanged) {
      // Drop any prior unpaid SumUp session so the new authoritative amount is charged.
      record = {
        ...record,
        journey: {
          ...j,
          expressDropOffSelected: checkoutPricing.persisted.expressDropOffSelected,
          expressDropOffFee: checkoutPricing.persisted.expressDropOffFee,
          expressDropOffAirport: checkoutPricing.persisted.expressDropOffAirport,
        },
        quotedAmount: nextQuotedAmount,
        quotedAmountLabel: formatQuickQuoteAmount(nextQuotedAmount),
        status: "open",
        checkoutId: undefined,
        checkoutReference: undefined,
        paymentUrl: undefined,
      };
      await saveQuickQuote(env.TRACKING_STORE, record);
    }

    booking = {
      ...booking,
      ...j.diaryRoute,
      pickupLabel: j.pickupAddress,
      dropoffLabel: j.dropoffAddress,
      returnJourney: Boolean(j.returnJourney),
      tripDate: j.outboundDate,
      tripTime: j.outboundTime,
      returnDate: j.returnDate ?? "",
      returnTime: j.returnTime ?? "",
      passengers: j.passengers,
      suitcases: j.suitcases,
      flightNumber: booking.flightNumber || j.flightNumber || "",
      returnFlightNumber: booking.returnFlightNumber || j.returnFlightNumber || "",
      vehicle: j.vehicleType || booking.vehicle,
      isAirportTrip: Boolean(j.airportCode),
      airportCode: j.airportCode ?? booking.airportCode,
      isFromAirport: j.fromAirport,
      expressDropOffSelected: checkoutPricing.persisted.expressDropOffSelected,
      expressDropOffFee: checkoutPricing.persisted.expressDropOffFee,
      expressDropOffAirport: checkoutPricing.persisted.expressDropOffAirport,
      // From the stored quote (event name + child seat), not the browser's label.
      tripLabel: quickQuoteTripLabel(j),
      // Owner record of a booking paid at an Empty Run special price (Phase 0).
      ...emptyRunBookingFields,
      // And of one booked at a 10% offer price (#1407).
      ...bookingOfferFields(record),
    };
    if (record.promotionalOffer) offerQuote = record;

    const quickQuoteClosed = await blockedOwnerNoAvailabilityResponse(env, origin, booking);
    if (quickQuoteClosed) return quickQuoteClosed;
    const quickQuoteBlocked = await blockedCustomerSmartAvailabilityResponse(
      request,
      env,
      origin,
      booking,
    );
    if (quickQuoteBlocked) return quickQuoteBlocked;

    // A 10% offer lasts longer than a payment page. Only when the card provider is certain that its page closed unpaid does
    // the offer go on a new one. Any doubt stops here: nothing is released, and no second page is made. Every step can be
    // repeated: a try that fails part way leaves the closed page on the quotation, so the next one finds it again.
    if (offerQuote && record.checkoutId && record.paymentUrl) {
      try {
        const page = await earlierPaymentPage(apiKey, record.checkoutId);
        if (page === "paid") return json({ error: "This booking is already paid." }, 409, origin);
        if (page === "unclear") return json({ error: OFFER_CHECK_FAILED_MESSAGE, code: "offer_check_failed" }, 503, origin);
        // Open, and only just read: the same page, with no second look that could fail and end in another one.
        if (page === "open") return json({ ok: true, paymentUrl: record.paymentUrl, checkoutId: record.checkoutId, checkoutReference: record.checkoutReference }, 200, origin);
        if (page === "closed_unpaid") {
          // The time first, and only what that very page held; then the offer, only if that very page still has it.
          if (record.checkoutReference) await releaseExpiredCheckout(env as never, { reference: record.checkoutReference, checkoutId: record.checkoutId });
          await freeOfferFromClosedPage(env, record, record.checkoutId);
          closedOfferCheckoutId = record.checkoutId;
        }
      } catch (error) {
        console.error("[promotional-offer] earlier payment page not checked", error instanceof Error ? error.message : "");
        return json({ error: OFFER_CHECK_FAILED_MESSAGE, code: "offer_check_failed" }, 503, origin);
      }
    }

    // Reuse unpaid checkout when present and amount still matches.
    if (record.checkoutId && record.paymentUrl && !offerQuote) {
      try {
        const existingCheckout = await getSumUpCheckout(apiKey, record.checkoutId);
        if (isSumUpCheckoutPaid(existingCheckout)) {
          return json({ error: "This booking is already paid." }, 409, origin);
        }
        return json(
          {
            ok: true,
            paymentUrl: record.paymentUrl,
            checkoutId: record.checkoutId,
            checkoutReference: record.checkoutReference,
          },
          200,
          origin,
        );
      } catch {
        // Fall through and create a fresh checkout.
      }
    }

    quickQuoteId = record.id;
    amount = Math.round(record.quotedAmount * 100) / 100;
    // Website-engine quotes only — never mislabel an owner-manual fare as a website price.
    standardWebsiteAmount = quickQuoteCheckoutStandardWebsiteAmount(record);
  } else if (savedQuoteTokenRaw) {
    // Saved Quote: locked KV price UNLESS the customer changed date/time — then recalculate.
    if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
      return json(
        { error: "Booking store is not configured — cannot start a paid checkout safely" },
        503,
        origin,
      );
    }
    const resolved = await resolveSavedQuoteForPayment(env.TRACKING_STORE, savedQuoteTokenRaw);
    if (!resolved.ok) {
      return json({ error: resolved.error }, resolved.status, origin);
    }
    if (!booking) {
      return json({ error: "Missing customer booking details for this quote." }, 400, origin);
    }
    const sq = resolved.record;
    const sj = sq.journey;
    const requestedDate = String(booking.tripDate || sj.tripDate).trim();
    const requestedTime = String(booking.tripTime || sj.tripTime).trim();

    savedQuoteToken = normalizeSavedQuoteToken(sq.token);
    savedQuoteReference = sq.reference;

    {
      // Saved fares are snapshots: always recalculate before payment.
      const priced = await buildAuthoritativeSavedQuotePricing({
        journey: {
          ...sj,
          tripDate: requestedDate,
          tripTime: requestedTime,
          returnDate: booking.returnDate || sj.returnDate,
          returnTime: booking.returnTime || sj.returnTime,
        },
        googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
        // Saved before the 5% return discount was retired? Re-price with the rate it was quoted at.
        pricing: savedQuotePricingFor(await loadOwnerPricingOrDefault(env), sq),
        env,
        airportToAirport: true,
      });
      if (!priced.ok) {
        return json({ error: priced.message }, 422, origin);
      }
      amount = priced.pricing.totalAmount;
      standardWebsiteAmount = amount;
      const accepted = Number(body.acceptedFinalAmountGbp ?? body.customerDisplayedFinalAmountGbp ?? body.amount);
      if (!Number.isFinite(accepted) || !checkoutAmountsMatch(accepted, amount)) {
        return json(buildFareMismatchPaymentError(accepted, amount), 409, origin);
      }
      // Still attach token so finalize can mark booked; price is the requoted amount.
      const restoredAttribution = mergeSavedQuoteAttributionForPayment({
        bookingAttribution: booking.attribution,
        savedAttribution: sq.attribution,
        savedAttributionConsent: sq.attributionConsent,
        measurementConsent: parseMeasurementConsent(body.measurementConsent),
      });
      const {
        attribution: _discardBookingAttribution,
        ...bookingWithoutAttribution
      } = booking as typeof booking & { attribution?: unknown };
      booking = {
        ...bookingWithoutAttribution,
        pickupLabel: sj.pickupLabel,
        dropoffLabel: sj.dropoffLabel,
        returnJourney: Boolean(sj.returnJourney),
        tripDate: requestedDate,
        tripTime: requestedTime,
        returnDate: booking.returnDate || sj.returnDate || "",
        returnTime: booking.returnTime || sj.returnTime || "",
        passengers: sj.passengers,
        suitcases: sj.suitcases,
        flightNumber: booking.flightNumber || sj.flightNumber || "",
        returnFlightNumber: booking.returnFlightNumber || sj.returnFlightNumber || "",
        vehicle: sj.vehicle || booking.vehicle,
        isAirportTrip: Boolean(sj.isAirportTrip || sj.airportCode),
        airportCode: sj.airportCode ?? booking.airportCode,
        isFromAirport:
          typeof sj.isFromAirport === "boolean" ? sj.isFromAirport : booking.isFromAirport,
        tripLabel: sj.tripLabel || booking.tripLabel || "Airport transfer",
        journeyDistance: sj.journeyDistance,
        journeyDuration: sj.journeyDuration,
        pickupLat: sj.pickupLat,
        pickupLng: sj.pickupLng,
        dropoffLat: sj.dropoffLat,
        dropoffLng: sj.dropoffLng,
        ...(restoredAttribution ? { attribution: restoredAttribution } : {}),
      };
    }
  }

  // Open website booking (QuoteCard): client amount is the transfer fare only
  // (journey + any embedded airport fixed costs, BEFORE Express).
  // Express and any return-offer 5% are composed authoritatively here.
  if (
    booking &&
    !shortNoticeToken &&
    !a2aQuoteToken &&
    !personalQuoteCode &&
    !quickQuoteId &&
    !savedQuoteToken
  ) {
    const transferPrePromo = Math.round(Number(amount) * 100) / 100;
    const claimedJourney = Number(body.journeyFareGbp);
    const claimedFixed = Number(body.airportFixedCostsGbp);
    const removedAirportFeeIds = Array.isArray(body.removedAirportFeeIds)
      ? body.removedAirportFeeIds.map((id: unknown) => String(id).trim()).filter(Boolean)
      : [];

    // Never trust body.routeMetrics / client journeyDistance|Duration / client lat/lng
    // for SumUp. Resolve driving metrics server-side from selected place IDs
    // (Worker Google/Ideal/GetAddress keys → coords → OSRM). Served airports use
    // catalogue coordinates. Text-label geocode is fallback only.
    // Retry once for transient Google/OSRM failures — do not tell the customer
    // to reselect addresses when the route service itself failed.
    const paymentPickupLabel = String(booking.pickupLabel ?? "");
    const paymentDropoffLabel = String(booking.dropoffLabel ?? "");
    const paymentPickupPlaceId = String(body.pickupPlaceId ?? "").trim();
    const paymentDropoffPlaceId = String(body.dropoffPlaceId ?? "").trim();
    const receiptPricing = await loadOwnerPricingOrDefault(env);
    const receiptVehicleType: VehicleType = canonicalVehicleType(booking.vehicle);
    let receiptClaims: QuoteReceiptClaims | null = null;
    // New forms always submit per-visit choices (including an empty object).
    // This protocol selects policy, never a price; both policies recalculate fees.
    const rawBooking = body.booking as Record<string, unknown> | undefined;
    let legacyAccess = !(body.quoteProtocol === "optional-terminal-access-v4" ||
      body.terminalAccessChoices != null || rawBooking?.terminalAccessChoices != null ||
      String(body.quoteReceipt ?? "").startsWith("v4-optional-terminal-access."));
    if (
      isProfitabilityProtectionActive(receiptPricing.profitability) ||
      isPositioningChargeActive(receiptPricing.profitability) ||
      normalizeDerryCorridor(receiptPricing.derryCorridor).enabled ||
      isAnyCityCentreFareOn(receiptPricing) ||
      body.quoteReceipt != null
    ) {
      const receiptSecret = env.QUOTE_RECEIPT_SECRET?.trim() ?? "";
      if (!receiptSecret && body.quoteReceipt != null) {
        return json({error: QUOTE_RECEIPT_REFRESH_MESSAGE, code: "quote_refresh_required"}, 409, origin);
      }
      if (!receiptSecret) {
        console.warn("[quote-receipt] secret_missing; payment will re-quote on the server");
      }
      const decision = !receiptSecret
        ? null
        : await decideQuoteReceiptPayment({
        protectionActive: true,
        secret: receiptSecret,
        token: body.quoteReceipt,
        nowMs: Date.now(),
        expected: {
          pricingVersion: receiptPricing.version,
          pickupPlaceId: paymentPickupPlaceId,
          dropoffPlaceId: paymentDropoffPlaceId,
          pickupAddress: paymentPickupLabel,
          dropoffAddress: paymentDropoffLabel,
          vehicleType: receiptVehicleType,
          passengers: Number(booking.passengers),
          suitcases: Number(booking.suitcases),
          outboundDate: String(booking.tripDate ?? ""),
          outboundTime: String(booking.tripTime ?? ""),
          returnJourney: Boolean(booking.returnJourney),
          returnDate: String(booking.returnDate ?? ""),
          returnTime: String(booking.returnTime ?? ""),
        },
      });
      if (decision && decision.action !== "accept") {
        console.warn(
          `[quote-receipt] refresh reason=${decision.action === "refresh" ? decision.reason : "refresh"}`,
        );
        return json(
          {
            error: QUOTE_RECEIPT_REFRESH_MESSAGE,
            code: "quote_refresh_required",
          },
          409,
          origin,
        );
      }
      if (decision && decision.action === "accept") {
        receiptClaims = decision.claims;
        legacyAccess = decision.format === "v2-bfs-minimum";
        if (legacyAccess && (body.quoteProtocol === "optional-terminal-access-v4" || body.terminalAccessChoices != null || rawBooking?.terminalAccessChoices != null)) {
          return json({error: QUOTE_RECEIPT_REFRESH_MESSAGE, code: "quote_refresh_required"}, 409, origin);
        }
      }
    }
    // Smart Journey (Stage 2c): an optional fare the customer chose instead of the normal quote.
    // Checked again here; the price comes from the signed offer, never from the browser.
    if (body.smartJourneyOffer != null) {
      // No discount stacking: a return-offer link refuses the Smart Journey fare (decideSmartJourneyCheckout).
      const sjDecision =
        receiptClaims && !receiptClaims.emptyRun && !booking.returnJourney
          ? await decideSmartJourneyCheckout(env as never, { token: body.smartJourneyOffer, receipt: receiptClaims, nowMs: Date.now(), returnOfferToken })
          : ({ ok: false, reason: "no_receipt", message: SJ_OFFER_GONE_MESSAGE } as const);
      if (!sjDecision.ok) {
        console.warn(`[smart-journey] checkout refused: ${sjDecision.reason}`);
        return json({ error: sjDecision.message, code: "smart_journey_unavailable" }, 409, origin);
      }
      smartJourneyCheckout = sjDecision;
    }
    // Empty Run special price (Phase 0 safety fix). The signed receipt records what a special
    // price rests on. Before anything is charged, confirm the empty journey behind it still
    // exists: the booking that created it may have been cancelled or moved, the time may have
    // been taken, or the owner may have switched the discount off since the quote was made.
    if (receiptClaims?.emptyRun) {
      const recheck = await recheckEmptyRunPrice({
        store: env.TRACKING_STORE,
        snapshot: receiptClaims.emptyRun,
        tripDate: receiptClaims.outboundDate,
        tripTime: receiptClaims.outboundTime,
        returnJourney: receiptClaims.returnJourney,
        forceEnabled: emptyRunPreviewForced(env),
      });
      if (recheck.status === "unverified") {
        // Never charge a special price that could not be checked. The customer refreshes the quote.
        return json({ error: QUOTE_RECEIPT_REFRESH_MESSAGE, code: "quote_refresh_required" }, 409, origin);
      }
      if (recheck.status === "valid") {
        emptyRunAppliedToFare = true;
        emptyRunBookingFields = buildEmptyRunBookingFields({
          normalAmountGbp: receiptClaims.emptyRun.normalAmountGbp,
          discountedAmountGbp: receiptClaims.emptyRun.discountedAmountGbp,
          sourceBookingId: recheck.sourceBookingId,
          direction: recheck.direction,
          channel: "website",
        });
      } else {
        // Ended. The fare that applies now replaces the receipt's fare below, and the accepted
        // amount check then stops the payment so the customer can review the new price.
        emptyRunPriceEnded = recheck;
        emptyRunAppliedToFare = recheck.stillDiscounted;
        // A discount of a different amount now applies (the owner changed its settings). It is
        // only ever charged if the customer's accepted amount already equals it, and is then
        // recorded like any other special price.
        if (recheck.stillDiscounted) {
          emptyRunBookingFields = buildEmptyRunBookingFields({
            normalAmountGbp: receiptClaims.emptyRun.normalAmountGbp,
            discountedAmountGbp: recheck.currentFare.amountGbp,
            sourceBookingId: recheck.sourceBookingId,
            direction: recheck.direction,
            channel: "website",
          });
        }
      }
    }
    const resolvePaymentRoute = () =>
      resolveRouteOutcomeWithRetry(() =>
        resolveWorkerTripRouteMetricsForPayment({
          pickupAddress: paymentPickupLabel,
          dropoffAddress: paymentDropoffLabel,
          pickupPlaceId: paymentPickupPlaceId || null,
          dropoffPlaceId: paymentDropoffPlaceId || null,
          googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
          getAddressApiKey: env.GETADDRESS_API_KEY,
        }),
      );
    // A signed receipt carries the fare and the passenger route, but never the
    // address coordinates. The drive-to-pickup charge needs them for the
    // per-leg split, so resolve them (same resolver as the quote) when ON.
    const receiptCoordinates =
      receiptClaims &&
      (isPositioningChargeActive(receiptPricing.profitability) ||
        normalizeDerryCorridor(receiptPricing.derryCorridor).enabled ||
        isAnyCityCentreFareOn(receiptPricing))
        ? await resolvePaymentRoute()
        : null;
    // The receipt holds the price, not where the journey goes, so both ends are checked here too (#1451). When no
    // position was looked up, or the lookup failed, the server's own signed check stands. A price signed before that
    // check existed (they last 3 hours) needs what the server already knows.
    if (receiptClaims && !receiptCoordinates?.ok && (!receiptClaims.serviceAreaChecked || receiptCoordinates?.reason === "outside_service_area" || receiptCoordinates?.reason === "address_mismatch")) {
      if (receiptCoordinates?.reason === "address_mismatch") return json(paymentErrorForRouteFailure("address_mismatch", receiptCoordinates.endpoint), 409, origin);
      const ends = [
        { endpoint: "pickup" as const, evidence: serviceAreaEvidence({ address: paymentPickupLabel, placeId: paymentPickupPlaceId }) },
        { endpoint: "dropoff" as const, evidence: serviceAreaEvidence({ address: paymentDropoffLabel, placeId: paymentDropoffPlaceId }) },
      ];
      const outside = receiptCoordinates?.reason === "outside_service_area"
        ? receiptCoordinates.endpoint
        : ends.find((end) => end.evidence === "outside")?.endpoint;
      if (outside) return json(paymentErrorForRouteFailure("outside_service_area", outside), 409, origin);
      if (ends.some((end) => end.evidence === "unknown")) {
        // A failed lookup is worth another try. Otherwise the quote is made again, which confirms the addresses.
        return receiptCoordinates
          ? json(paymentErrorForRouteFailure("provider_unavailable"), 503, origin)
          : json({ error: QUOTE_RECEIPT_REFRESH_MESSAGE, code: "quote_refresh_required" }, 409, origin);
      }
    }
    const routeOutcome = receiptClaims
      ? {
          ok: true as const,
          metrics: {
            distanceKm: receiptClaims.distanceKm,
            durationMinutes: receiptClaims.durationMinutes,
          },
          pickup: receiptCoordinates?.ok ? receiptCoordinates.pickup : undefined,
          dropoff: receiptCoordinates?.ok ? receiptCoordinates.dropoff : undefined,
        }
      : await resolvePaymentRoute();
    if (!routeOutcome.ok) {
      const errBody = paymentErrorForRouteFailure(
        routeOutcome.reason,
        routeOutcome.endpoint,
      );
      const status =
        errBody.code === "route_service_unavailable" ? 503 : 409;
      return json(errBody, status, origin);
    }
    const routeMetrics = routeOutcome.metrics;
    booking = {
      ...booking,
      pickupPlaceId: paymentPickupPlaceId || undefined,
      dropoffPlaceId: paymentDropoffPlaceId || undefined,
      routeDistanceKm: routeMetrics.distanceKm,
      routeDurationMinutes: routeMetrics.durationMinutes,
      ...(routeOutcome.pickup
        ? { pickupLat: routeOutcome.pickup.lat, pickupLng: routeOutcome.pickup.lng }
        : {}),
      ...(routeOutcome.dropoff
        ? { dropoffLat: routeOutcome.dropoff.lat, dropoffLng: routeOutcome.dropoff.lng }
        : {}),
    };

    // Airport identity / direction from pickup/drop-off labels vs SERVED_AIRPORTS.
    // Never trust client airportCode / isFromAirport / journeyKind / A2A flags.
    const airportCtxResult = resolvePaymentAirportContextFromAddresses(
      paymentPickupLabel,
      paymentDropoffLabel,
    );
    if (!airportCtxResult.ok) {
      return json({ error: airportCtxResult.error }, 409, origin);
    }
    const airportContext = airportCtxResult.context;
    const dublinAirportJourney =
      airportContext.airportCode === "DUB" ||
      airportContext.pickupAirportCode === "DUB" ||
      airportContext.dropoffAirportCode === "DUB";

    let authoritativeQuote: {
      preserveBfsMinimumPence?: boolean;
      amountGbp: number;
      journeyFareGbp: number;
      dublinTollsGbp?: number;
      airportFixedCostsGbp: number;
      nightWeekendSurchargeGbp?: number;
      outboundOneWayBeforeAccessGbp?: number;
      returnOneWayBeforeAccessGbp?: number;
      outboundFixedGbp?: number;
      returnFixedGbp?: number;
    } | null = null;
    const pricing = await loadOwnerPricingOrDefault(env);
    // Server-resolved coordinates only (never the browser's lat/lng).
    const positioning = await resolvePositioningChargeGbp({
      settings: pricing.profitability,
      airportTransfer:
        Boolean(airportContext.airportCode) &&
        !(airportContext.pickupAirportCode && airportContext.dropoffAirportCode),
      addressToAddress: !airportContext.isAirportTrip,
      fromAirport: Boolean(airportContext.fromAirport),
      pickup: routeOutcome.pickup ?? null,
      dropoff: routeOutcome.dropoff ?? null,
    });
    // Dublin tolls on address-to-address jobs — same resolver as the quote.
    const dublinTolls = airportContext.isAirportTrip
      ? undefined
      : resolveDublinTollAllowance({
          pickup: routeOutcome.pickup ?? null,
          dropoff: routeOutcome.dropoff ?? null,
          pickupLabel: booking.pickupLabel,
          dropoffLabel: booking.dropoffLabel,
          durationMinutes: routeMetrics?.durationMinutes ?? null,
          outboundDate: booking.tripDate,
          outboundTime: booking.tripTime,
          returnJourney: Boolean(booking.returnJourney),
          returnDate: booking.returnDate,
          returnTime: booking.returnTime,
        });
    const paymentRouteMiles = routeMetrics.distanceKm * 0.621371;
    if (publicVehicleRequiresPersonalQuote(booking.vehicle, pricing, false, paymentRouteMiles, Number(booking.passengers))) {
      return json({ error: vehiclePersonalQuoteMessage(booking.vehicle, pricing, paymentRouteMiles), code: MINIBUS_PERSONAL_QUOTE_CODE }, 409, origin);
    }
    const requoteMinibusOn = pricing.minibus.publicEnabled === true;
    if (!isValidPublicPassengerCount(Number(booking.passengers), requoteMinibusOn)) {
      return json(
        {
          error: publicPassengerLimitMessage(requoteMinibusOn),
          code: requoteMinibusOn ? "passenger_limit" : PUBLIC_MINIBUS_UNAVAILABLE_CODE,
        },
        requoteMinibusOn ? 400 : 409,
        origin,
      );
    }
    if (!isValidPublicSuitcaseCount(Number(booking.suitcases), requoteMinibusOn)) {
      return json(
        {
          error: publicSuitcaseLimitMessage(requoteMinibusOn),
          code: requoteMinibusOn ? "luggage_limit" : PUBLIC_MINIBUS_UNAVAILABLE_CODE,
        },
        requoteMinibusOn ? 400 : 409,
        origin,
      );
    }
    const vehicleType: VehicleType = canonicalVehicleType(booking.vehicle);
    if (
      !publicMinibusAllowed(vehicleType, {
        publicMinibusEnabled: pricing.minibus.publicEnabled === true,
        ownerMode: false,
      })
    ) {
      return json(
        {
          error: PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE,
          code: PUBLIC_MINIBUS_UNAVAILABLE_CODE,
        },
        409,
        origin,
      );
    }
    const schedule = {
      outboundDate: booking.tripDate,
      outboundTime: booking.tripTime,
      returnDate: booking.returnDate,
      returnTime: booking.returnTime,
      returnJourney: Boolean(booking.returnJourney),
    };

    if (receiptClaims) {
      // A special price that has ended is never charged: the fare that applies now is used instead.
      const currentFare = emptyRunPriceEnded && receiptClaims.emptyRun ? emptyRunPriceEnded.currentFare : null;
      authoritativeQuote = {
        amountGbp:
          currentFare && receiptClaims.emptyRun
            ? Math.round(
                (receiptClaims.transferAmountGbp - receiptClaims.emptyRun.discountedAmountGbp + currentFare.amountGbp) * 100,
              ) / 100
            : receiptClaims.transferAmountGbp,
          preserveBfsMinimumPence: Boolean(receiptClaims.preserveBfsMinimumPence),
        journeyFareGbp: currentFare ? currentFare.journeyFareGbp : receiptClaims.journeyFareGbp,
        dublinTollsGbp: (dublinTolls?.outboundGbp ?? 0) + (booking.returnJourney ? dublinTolls?.returnGbp ?? 0 : 0),
        airportFixedCostsGbp: receiptClaims.airportFixedCostsGbp,
        nightWeekendSurchargeGbp: currentFare ? currentFare.nightWeekendSurchargeGbp : receiptClaims.nightWeekendSurchargeGbp,
      };
    } else if (
      airportContext.isAirportToAirport &&
      airportContext.pickupAirportCode &&
      airportContext.dropoffAirportCode
    ) {
      const a2aQuote = calculateAirportToAirportQuote(
        airportContext.pickupAirportCode,
        airportContext.dropoffAirportCode,
        booking.pickupLabel,
        booking.dropoffLabel,
        vehicleType,
        Boolean(booking.returnJourney),
        schedule,
        routeMetrics,
        pricing,
      );
      if (a2aQuote && Number.isFinite(a2aQuote.amount) && a2aQuote.amount >= 1) {
        authoritativeQuote = {
          amountGbp: Math.round(a2aQuote.amount * 100) / 100,
          preserveBfsMinimumPence: Boolean(a2aQuote.preserveBfsMinimumPence),
          journeyFareGbp:
            typeof a2aQuote.journeyFareGbp === "number"
              ? Math.round(a2aQuote.journeyFareGbp * 100) / 100
              : Math.max(
                  0,
                  Math.round(
                    (a2aQuote.amount - (a2aQuote.airportFixedCostsGbp ?? 0)) * 100,
                  ) / 100,
                ),
          dublinTollsGbp: (dublinTolls?.outboundGbp ?? 0) + (booking.returnJourney ? dublinTolls?.returnGbp ?? 0 : 0),
          airportFixedCostsGbp:
            typeof a2aQuote.airportFixedCostsGbp === "number"
              ? Math.round(a2aQuote.airportFixedCostsGbp * 100) / 100
              : 0,
          nightWeekendSurchargeGbp:
            typeof a2aQuote.nightWeekendSurchargeGbp === "number"
              ? Math.round(a2aQuote.nightWeekendSurchargeGbp * 100) / 100
              : 0,
          outboundOneWayBeforeAccessGbp: a2aQuote.outboundOneWayBeforeAccessGbp,
          returnOneWayBeforeAccessGbp: a2aQuote.returnOneWayBeforeAccessGbp,
          outboundFixedGbp: a2aQuote.outboundFixedGbp,
          returnFixedGbp: a2aQuote.returnFixedGbp,
        };
      }
    } else {
      const requote = calculateAuthoritativeWebsiteQuote({
        positioningChargeGbp: positioning.chargeGbp,
        corridorEndpoints: { pickup: routeOutcome.pickup ?? null, dropoff: routeOutcome.dropoff ?? null },
        tollAllowance: dublinTolls,
        airportCode: airportContext.airportCode,
        fromAirport: airportContext.fromAirport,
        pickupAddress: booking.pickupLabel,
        dropoffAddress: booking.dropoffLabel,
        returnJourney: Boolean(booking.returnJourney),
        outboundDate: booking.tripDate,
        outboundTime: booking.tripTime,
        returnDate: booking.returnDate,
        returnTime: booking.returnTime,
        passengers: Number(booking.passengers),
        suitcases: Number(booking.suitcases),
        routeMetrics,
        vehicleType,
        pricing,
        ownerMode: false,
        maxPassengers: publicMaxPassengers(pricing.minibus.publicEnabled),
      });
      if (!requote.ok && requote.reason === "vehicle_unavailable") {
        return json(
          {
            error: requote.message || PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE,
            code: PUBLIC_MINIBUS_UNAVAILABLE_CODE,
          },
          409,
          origin,
        );
      }
      if (requote.ok) {
        const journeyFareGbp =
          typeof requote.journeyFareGbp === "number"
            ? requote.journeyFareGbp
            : Math.max(
                0,
                Math.round(
                  (requote.amount - (requote.airportFixedCostsGbp ?? 0)) * 100,
                ) / 100,
              );
        authoritativeQuote = {
          amountGbp: requote.amount,
          preserveBfsMinimumPence: Boolean(requote.preserveBfsMinimumPence),
          journeyFareGbp,
          dublinTollsGbp: typeof requote.dublinTollsGbp === "number"
            ? requote.dublinTollsGbp
            : (dublinTolls?.outboundGbp ?? 0) + (booking.returnJourney ? dublinTolls?.returnGbp ?? 0 : 0),
          airportFixedCostsGbp: requote.airportFixedCostsGbp ?? 0,
          nightWeekendSurchargeGbp: requote.nightWeekendSurchargeGbp ?? 0,
          outboundOneWayBeforeAccessGbp: requote.outboundOneWayBeforeAccessGbp,
          returnOneWayBeforeAccessGbp: requote.returnOneWayBeforeAccessGbp,
          outboundFixedGbp: requote.outboundFixedGbp,
          returnFixedGbp: requote.returnFixedGbp,
        };
      }
    }

    if (!authoritativeQuote) {
      return json(
        {
          error:
            "Quote amount is out of date. Please refresh your quote and try again.",
        },
        409,
        origin,
      );
    }

    const protectedFare = receiptClaims
      ? null
      : await applyProfitabilityProtection({
      postcodeContext: airportContext.airportCode && !(airportContext.pickupAirportCode && airportContext.dropoffAirportCode)
        ? { address: airportContext.fromAirport ? booking.dropoffLabel : booking.pickupLabel, airportCode: airportContext.airportCode, fromAirport: airportContext.fromAirport }
        : undefined,
      pricing,
      vehicleType,
      routeMetrics,
      pickup: routeOutcome.pickup ?? null,
      dropoff: routeOutcome.dropoff ?? null,
      returnJourney: Boolean(booking.returnJourney),
      dublinAirportJourney,
      schedule,
      existing: {
        amountGbp: authoritativeQuote.amountGbp,
        journeyFareGbp: authoritativeQuote.journeyFareGbp,
        airportFixedCostsGbp: authoritativeQuote.airportFixedCostsGbp,
        nightWeekendSurchargeGbp: authoritativeQuote.nightWeekendSurchargeGbp ?? 0,
        outboundOneWayBeforeAccessGbp: authoritativeQuote.outboundOneWayBeforeAccessGbp,
        returnOneWayBeforeAccessGbp: authoritativeQuote.returnOneWayBeforeAccessGbp,
        outboundFixedGbp: authoritativeQuote.outboundFixedGbp,
        returnFixedGbp: authoritativeQuote.returnFixedGbp,
      },
    });
    if (protectedFare?.applied) {
      authoritativeQuote = {
        amountGbp: protectedFare.amountGbp,
        journeyFareGbp: protectedFare.journeyFareGbp,
        airportFixedCostsGbp: protectedFare.airportFixedCostsGbp,
        nightWeekendSurchargeGbp: protectedFare.nightWeekendSurchargeGbp,
        outboundOneWayBeforeAccessGbp:
          protectedFare.outboundOneWayBeforeAccessGbp ??
          authoritativeQuote.outboundOneWayBeforeAccessGbp,
        returnOneWayBeforeAccessGbp:
          protectedFare.returnOneWayBeforeAccessGbp ??
          authoritativeQuote.returnOneWayBeforeAccessGbp,
        outboundFixedGbp: authoritativeQuote.outboundFixedGbp,
        returnFixedGbp: authoritativeQuote.returnFixedGbp,
      };
    }

    // Empty Run discount when payment re-quotes without a signed receipt, so the
    // customer pays the same cheaper fare they were quoted. Fail-open.
    if (!receiptClaims) {
      const emptyRun = await evaluateEmptyRunSafely({
        store: env.TRACKING_STORE,
        forceEnabled: emptyRunPreviewForced(env),
        request: {
          pickupLabel: booking.pickupLabel,
          dropoffLabel: booking.dropoffLabel,
          pickup: routeOutcome.pickup ?? null,
          dropoff: routeOutcome.dropoff ?? null,
          airportCode: airportContext.airportCode ?? null,
          fromAirport: Boolean(airportContext.fromAirport) || Boolean(airportContext.pickupAirportCode),
          tripDate: String(booking.tripDate ?? ""),
          tripTime: String(booking.tripTime ?? ""),
          durationMinutes: routeMetrics.durationMinutes,
          returnJourney: Boolean(booking.returnJourney),
          vehicle: vehicleType,
        },
        fare: {
          amountGbp: authoritativeQuote.amountGbp,
          journeyFareGbp: authoritativeQuote.journeyFareGbp,
          airportFixedCostsGbp: authoritativeQuote.airportFixedCostsGbp,
          nightWeekendSurchargeGbp: authoritativeQuote.nightWeekendSurchargeGbp ?? 0,
        },
      });
      if (emptyRun?.applied && emptyRun.fare) {
        emptyRunAppliedToFare = true;
        emptyRunBookingFields = buildEmptyRunBookingFields({
          normalAmountGbp: emptyRun.normalAmountGbp ?? authoritativeQuote.amountGbp,
          discountedAmountGbp: emptyRun.fare.amountGbp,
          sourceBookingId: emptyRun.parentJobId,
          direction: emptyRun.direction,
          channel: "website",
        });
        authoritativeQuote = {
          ...authoritativeQuote,
          amountGbp: emptyRun.fare.amountGbp,
          journeyFareGbp: emptyRun.fare.journeyFareGbp,
          airportFixedCostsGbp: emptyRun.fare.airportFixedCostsGbp,
          nightWeekendSurchargeGbp: emptyRun.fare.nightWeekendSurchargeGbp,
          outboundOneWayBeforeAccessGbp:
            typeof authoritativeQuote.outboundOneWayBeforeAccessGbp === "number"
              ? Math.round((authoritativeQuote.outboundOneWayBeforeAccessGbp - (emptyRun.savingGbp ?? 0)) * 100) / 100
              : undefined,
        };
      }
    }

    const transferResolution = resolveOpenWebsitePaymentTransferFares({
      legacyNiAccess: legacyAccess,
      clientTransferAmountGbp: transferPrePromo,
      claimedJourneyFareGbp: Number.isFinite(claimedJourney) ? claimedJourney : null,
      claimedAirportFixedCostsGbp: Number.isFinite(claimedFixed) ? claimedFixed : null,
      removedAirportFeeIds,
      booking,
      // Server-resolved metrics only — never body.routeMetrics / client labels.
      routeMetrics,
      authoritativeQuote,
      airportContext,
    });
    if (!transferResolution.ok) {
      return json({ error: transferResolution.error }, 409, origin);
    }
    const journeyFareGbp = transferResolution.journeyFareGbp;
    const airportFixedCostsGbp = transferResolution.airportFixedCostsGbp;

    // Resolve configured optional charges server-side, never from browser amounts.
    const express = resolveExpressDropOff({
      airportCode: airportContext.airportCode,
      fromAirport: airportContext.fromAirport,
      returnJourney: booking.returnJourney,
      selected: true,
      outboundSelected: true,
      returnSelected: true,
    });
    const expressPersisted = toExpressDropOffPersistedFields(express);
    const quotedAccess = (legacyAccess ? quoteLegacyAirportAccessCharges : quoteAirportAccessCharges)({
      expressLegs: express.legs,
      airportCode: airportContext.airportCode,
      fromAirport: airportContext.fromAirport,
      returnJourney: booking.returnJourney,
      isAirportToAirport: airportContext.isAirportToAirport,
      pickupAirportCode: airportContext.pickupAirportCode,
      dropoffAirportCode: airportContext.dropoffAirportCode,
      outboundChoice: optionalMeetGreetSelected && airportContext.airportCode !== "DUB" ? "meet-greet" : booking.outboundAirportAccessOption,
      returnChoice: booking.returnAirportAccessOption,
      fees: pricing.meetGreet,
      terminalAccessFees: pricing.terminalAccess,
      visitChoices: booking.terminalAccessChoices,
      meetGreetIncluded: isExecutiveVehicle(vehicleType),
      // Owner, 25 Dec 2026: Meet & Greet is to be charged on top of the always-included terminal
      // charge. The paying page says which rule its total follows, and the amount is worked out
      // here by that rule: a page that sends no marker totalled the earlier way and is charged the
      // price it showed, never refused and never a different amount. The rule is always named
      // here, so this handler does not move when the rule for new prices does.
      meetGreetRule: body.meetGreetPricing === MEET_GREET_PRICING_ON_TOP ? "on-top" : "replaces-terminal-access",
    });
    const persisted = {
      ...expressPersisted,
      expressDropOffSelected: quotedAccess.expressDropOffSelected,
      expressDropOffFee: quotedAccess.expressDropOffFee,
      expressDropOffAirport: quotedAccess.expressDropOffAirport,
      outboundExpressDropOffSelected: quotedAccess.outboundExpressDropOffSelected,
      returnExpressDropOffSelected: quotedAccess.returnExpressDropOffSelected,
      outboundAirportAccessOption: quotedAccess.outboundAirportAccessOption,
      returnAirportAccessOption: quotedAccess.returnAirportAccessOption,
      outboundAirportAccessChargeGbp: quotedAccess.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: quotedAccess.returnAirportAccessChargeGbp,
    };

    let returnOfferDiscountRate = 0;
    if (returnOfferToken && env.TRACKING_STORE) {
      const resolvedOffer = await resolveReturnOfferForPayment(env.TRACKING_STORE, returnOfferToken, {
        pickupLabel: booking.pickupLabel,
        dropoffLabel: booking.dropoffLabel,
        returnJourney: Boolean(booking.returnJourney),
      });
      if (resolvedOffer.ok) {
        returnOfferDiscountRate = resolvedOffer.discountRate;
        returnOfferOriginalPaymentReference = resolvedOffer.record.originalPaymentReference;
      }
    }
    // Belt and braces for the rule above: a return-offer discount and a Smart Journey fare never combine.
    if (smartJourneyCheckout && returnOfferDiscountRate > 0) {
      console.warn("[smart-journey] checkout refused: return_offer_discount");
      return json({ error: SJ_OFFER_GONE_MESSAGE, code: "smart_journey_unavailable" }, 409, origin);
    }

    if (
      isExecutiveVehicle(vehicleType) &&
      !Number.isFinite(authoritativeQuote.outboundOneWayBeforeAccessGbp)
    ) {
      const legSchedule = {
        outboundDate: booking.tripDate,
        outboundTime: booking.tripTime,
        returnDate: booking.returnDate,
        returnTime: booking.returnTime,
        returnJourney: Boolean(booking.returnJourney),
      };
      if (
        airportContext.isAirportToAirport &&
        airportContext.pickupAirportCode &&
        airportContext.dropoffAirportCode
      ) {
        const legQuote = calculateAirportToAirportQuote(
          airportContext.pickupAirportCode,
          airportContext.dropoffAirportCode,
          booking.pickupLabel,
          booking.dropoffLabel,
          vehicleType,
          Boolean(booking.returnJourney),
          legSchedule,
          routeMetrics,
          pricing,
        );
        if (legQuote) {
          authoritativeQuote = {
            ...authoritativeQuote,
            outboundOneWayBeforeAccessGbp: legQuote.outboundOneWayBeforeAccessGbp,
            returnOneWayBeforeAccessGbp: legQuote.returnOneWayBeforeAccessGbp,
          };
        }
      } else {
        const legQuote = calculateAuthoritativeWebsiteQuote({
          positioningChargeGbp: positioning.chargeGbp,
          corridorEndpoints: { pickup: routeOutcome.pickup ?? null, dropoff: routeOutcome.dropoff ?? null },
          tollAllowance: dublinTolls,
          airportCode: airportContext.airportCode,
          fromAirport: airportContext.fromAirport,
          pickupAddress: booking.pickupLabel,
          dropoffAddress: booking.dropoffLabel,
          returnJourney: Boolean(booking.returnJourney),
          outboundDate: booking.tripDate,
          outboundTime: booking.tripTime,
          returnDate: booking.returnDate,
          returnTime: booking.returnTime,
          passengers: Number(booking.passengers),
          suitcases: Number(booking.suitcases),
          routeMetrics,
          vehicleType,
          pricing,
          ownerMode: false,
          maxPassengers: publicMaxPassengers(pricing.minibus.publicEnabled),
        });
        if (legQuote.ok) {
          let outboundLeg = legQuote.outboundOneWayBeforeAccessGbp;
          let returnLeg = legQuote.returnOneWayBeforeAccessGbp;
          const protectedLegs = await applyProfitabilityProtection({
            postcodeContext: airportContext.airportCode && !(airportContext.pickupAirportCode && airportContext.dropoffAirportCode)
              ? { address: airportContext.fromAirport ? booking.dropoffLabel : booking.pickupLabel, airportCode: airportContext.airportCode, fromAirport: airportContext.fromAirport }
              : undefined,
            pricing,
            vehicleType,
            routeMetrics,
            pickup: routeOutcome.pickup ?? null,
            dropoff: routeOutcome.dropoff ?? null,
            returnJourney: Boolean(booking.returnJourney),
            dublinAirportJourney,
            schedule: legSchedule,
            existing: {
              amountGbp: legQuote.amount,
              journeyFareGbp: legQuote.journeyFareGbp ?? legQuote.amount,
              airportFixedCostsGbp: legQuote.airportFixedCostsGbp ?? 0,
              nightWeekendSurchargeGbp: legQuote.nightWeekendSurchargeGbp ?? 0,
              outboundOneWayBeforeAccessGbp: outboundLeg,
              returnOneWayBeforeAccessGbp: returnLeg,
              outboundFixedGbp: legQuote.outboundFixedGbp,
              returnFixedGbp: legQuote.returnFixedGbp,
            },
          });
          if (protectedLegs.applied) {
            outboundLeg = protectedLegs.outboundOneWayBeforeAccessGbp ?? outboundLeg;
            returnLeg = protectedLegs.returnOneWayBeforeAccessGbp ?? returnLeg;
          }
          authoritativeQuote = {
            ...authoritativeQuote,
            outboundOneWayBeforeAccessGbp: outboundLeg,
            returnOneWayBeforeAccessGbp: returnLeg,
          };
        }
      }
    }

    if (promoCodeRequested) {
      // A signed quote receipt already carries any Empty Run (special price) saving; check
      // whether this journey gets one so a promo code is never stacked on top of it.
      if (receiptClaims && !emptyRunAppliedToFare) {
        const special = await evaluateEmptyRunSafely({
          store: env.TRACKING_STORE,
          forceEnabled: emptyRunPreviewForced(env),
          request: {
            pickupLabel: booking.pickupLabel,
            dropoffLabel: booking.dropoffLabel,
            pickup: routeOutcome.pickup ?? null,
            dropoff: routeOutcome.dropoff ?? null,
            airportCode: airportContext.airportCode ?? null,
            fromAirport: Boolean(airportContext.fromAirport) || Boolean(airportContext.pickupAirportCode),
            tripDate: String(booking.tripDate ?? ""),
            tripTime: String(booking.tripTime ?? ""),
            durationMinutes: routeMetrics.durationMinutes,
            returnJourney: Boolean(booking.returnJourney),
            vehicle: vehicleType,
          },
          fare: {
            amountGbp: authoritativeQuote.amountGbp,
            journeyFareGbp: authoritativeQuote.journeyFareGbp,
            airportFixedCostsGbp: authoritativeQuote.airportFixedCostsGbp,
            nightWeekendSurchargeGbp: authoritativeQuote.nightWeekendSurchargeGbp ?? 0,
          },
        });
        if (special?.applied) emptyRunAppliedToFare = true;
      }
      const promoReturnBlocked = promoBlockedByReturnDiscount(
        Boolean(booking.returnJourney),
        ownerPricingEngineOptions(pricing).returnDiscountRate,
      );
      const promoCheck = await checkPromoForWebsiteBooking(env, {
        code: promoCodeRequested,
        bookingEmail: booking.customerEmail,
        otherOfferApplied:
          returnOfferDiscountRate > 0 ||
          emptyRunAppliedToFare ||
          // Smart Journey fares never stack with promo codes.
          Boolean(smartJourneyCheckout) ||
          // Owner decision 4 Dec 2026: no promo code on top of the 5% return discount.
          promoReturnBlocked,
        journeyDates: [booking.tripDate, booking.returnJourney ? booking.returnDate : null],
      });
      if (!promoCheck.ok) {
        return json(
          {
            error:
              promoCheck.reason === "not_combinable" && promoReturnBlocked && returnOfferDiscountRate <= 0 && !emptyRunAppliedToFare
                ? PROMO_NOT_WITH_RETURN_DISCOUNT_MESSAGE
                : promoCheck.message ??
                  promoRejectMessage(promoCheck.reason, { minimumVehicleFareGbp: promoCheck.minimumVehicleFareGbp }),
            code: "promo_rejected",
            promoReason: promoCheck.reason,
          },
          409,
          origin,
        );
      }
      promoTerms = promoCheck.terms;
      promoEmailHashForBooking = promoCheck.emailHash;
    }

    const pricingOptions = ownerPricingEngineOptions(pricing);
    const preserveFixedFarePence = Boolean(authoritativeQuote.preserveBfsMinimumPence) || postcodeFareHasPence({ enabled: pricing.saloonFormula?.enabled === true ? false : pricing.postcodePricingEnabled, rules: pricing.postcodeRules, context: { address: airportContext.fromAirport ? booking.dropoffLabel : booking.pickupLabel, airportCode: airportContext.airportCode ?? "", fromAirport: airportContext.fromAirport }, vehicle: vehicleType, estateSupplement: pricing.estate.upliftGbp, returnJourney: Boolean(booking.returnJourney) });
    const breakdown = composeWebsiteFareBreakdown({
      preserveFixedFarePence,
      journeyFareBeforeAirportAccessGbp: journeyFareGbp,
      dublinTollsGbp: authoritativeQuote.dublinTollsGbp ?? 0,
      airportFixedCostsGbp,
      nightWeekendSurchargeGbp: authoritativeQuote.nightWeekendSurchargeGbp ?? 0,
      airportAccessChargeGbp: quotedAccess.airportAccessChargeGbp,
      outboundAirportAccessChargeGbp: persisted.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: persisted.returnAirportAccessChargeGbp,
      returnJourney: Boolean(booking.returnJourney),
      ...(returnOfferDiscountRate > 0 ? { returnOfferDiscountRate } : {}),
      ...(promoTerms ? { promoCode: promoTerms } : {}),
      ...(isExecutiveVehicle(vehicleType)
        ? {
            businessClassMinimumFareGbp: pricingOptions.executiveMinimumFareGbp,
            outboundOneWayBeforeAccessGbp: authoritativeQuote.outboundOneWayBeforeAccessGbp,
            returnOneWayBeforeAccessGbp: authoritativeQuote.returnOneWayBeforeAccessGbp,
            returnDiscountRate: pricingOptions.returnDiscountRate,
          }
        : {}),
    });

    if (promoTerms && breakdown.promoCodeStatus !== "applied") {
      const notWithReturn = breakdown.promoCodeStatus === "not_with_return_discount";
      return json(
        {
          error: notWithReturn ? PROMO_NOT_WITH_RETURN_DISCOUNT_MESSAGE : promoRejectMessage("minimum_fare", promoTerms),
          code: "promo_rejected",
          promoReason: notWithReturn ? "not_combinable" : "minimum_fare",
          promoEligibleVehicleFareGbp: breakdown.promoEligibleVehicleFareGbp,
        },
        409,
        origin,
      );
    }

    const optionalMeetGreet = quoteOptionalMeetGreet({
      selected: optionalMeetGreetSelected,
      pickupAirportCode: airportContext.pickupAirportCode || (airportContext.fromAirport ? airportContext.airportCode : null),
      fees: pricing.meetGreet,
      included: isExecutiveVehicle(vehicleType),
    });
    if (!optionalMeetGreet.ok) return json({ error: optionalMeetGreet.error }, 400, origin);
    const optionalMeetGreetFee = legacyAccess || airportContext.airportCode === "DUB" ? optionalMeetGreet.feeGbp : 0;
    const standardFinalAmountGbp = Math.round((breakdown.finalAmountPayableGbp + optionalMeetGreetFee) * 100) / 100;
    // Smart Journey replaces only the transfer price; optional extras stay at their normal price.
    const serverFinalAmountGbp =
      smartJourneyCheckout && receiptClaims
        ? Math.round((standardFinalAmountGbp - shownTransferGbp(receiptClaims) + smartJourneyCheckout.amountGbp) * 100) / 100
        : standardFinalAmountGbp;
    // Customer must have been shown/agreed this exact final amount (consent + breakdown).
    // Never silently substitute a recalculated SumUp charge.
    const acceptedFinalRaw = Number(
      body.acceptedFinalAmountGbp ?? body.customerDisplayedFinalAmountGbp,
    );
    if (!Number.isFinite(acceptedFinalRaw) || acceptedFinalRaw < 1) {
      return json(
        {
          error:
            "Quote amount is out of date. Please refresh your quote and try again.",
          code: "fare_mismatch",
          displayedAmountGbp: null,
          serverAmountGbp: serverFinalAmountGbp,
        },
        409,
        origin,
      );
    }
    if (!checkoutAmountsMatch(acceptedFinalRaw, serverFinalAmountGbp)) {
      const mismatch = buildFareMismatchPaymentError(acceptedFinalRaw, serverFinalAmountGbp);
      return json(
        // Same response as any other price change (the page re-quotes and asks the customer to
        // agree again); only the first sentence differs when a special price has ended.
        emptyRunPriceEnded
          ? { ...mismatch, error: emptyRunPriceEndedMessage(mismatch.displayedAmountGbp, mismatch.serverAmountGbp) }
          : mismatch,
        409,
        origin,
      );
    }

    // Security validator passed — charge the exact accepted amount (never £138.01 when they agreed £138).
    const sumUpChargeGbp = resolveSumUpChargeAmountGbp(
      acceptedFinalRaw,
      serverFinalAmountGbp,
      undefined,
      true,
    );
    if (sumUpChargeGbp == null) {
      return json(
        buildFareMismatchPaymentError(acceptedFinalRaw, serverFinalAmountGbp),
        409,
        origin,
      );
    }

    amount = sumUpChargeGbp;
    booking = {
      ...booking,
      // Persist server-derived airport identity (not client-tampered fields).
      airportCode: airportContext.airportCode ?? undefined,
      isFromAirport: airportContext.isAirportTrip
        ? airportContext.fromAirport
        : booking.isFromAirport,
      isAirportTrip: airportContext.isAirportTrip || booking.isAirportTrip,
      ...(airportContext.pickupAirportCode
        ? { pickupAirportCode: airportContext.pickupAirportCode }
        : {}),
      ...(airportContext.dropoffAirportCode
        ? { dropoffAirportCode: airportContext.dropoffAirportCode }
        : {}),
      ...(airportContext.isAirportToAirport ? { isAirportToAirport: true } : {}),
      expressDropOffSelected: persisted.expressDropOffSelected,
      expressDropOffFee: persisted.expressDropOffFee,
      expressDropOffAirport: persisted.expressDropOffAirport,
      outboundExpressDropOffSelected: persisted.outboundExpressDropOffSelected,
      returnExpressDropOffSelected: persisted.returnExpressDropOffSelected,
      outboundAirportAccessOption: optionalMeetGreetSelected ? "meet-greet" : persisted.outboundAirportAccessOption,
      returnAirportAccessOption: persisted.returnAirportAccessOption,
      airportAccessOption: optionalMeetGreetSelected ? "meet-greet" : quotedAccess.airportAccessOption,
      terminalAccessVisits: legacyAccess ? undefined : quotedAccess.legs.filter(visit => visit.airportCode === "BFS" || visit.airportCode === "BHD"),
      terminalAccessChoices: legacyAccess ? undefined : Object.fromEntries(quotedAccess.legs.filter(visit => visit.airportCode === "BFS" || visit.airportCode === "BHD").map(visit => [`${visit.leg}:${visit.airportCode}:${visit.service}`, visit.option])),
      outboundAirportAccessChargeGbp: persisted.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: persisted.returnAirportAccessChargeGbp,
      ...promoFieldsFromFareBreakdown(breakdown),
      meetGreetFeeGbp: quotedAccess.meetGreetFeeGbp + optionalMeetGreetFee || undefined,
      // Persist the amount the customer accepted and your card will be charged.
      finalAmountPayableGbp: sumUpChargeGbp,
      ...(returnOfferOriginalPaymentReference
        ? { returnOfferOriginalPaymentReference }
        : {}),
      ...(breakdown.returnOfferSavingGbp > 0
        ? { returnOfferSavingGbp: breakdown.returnOfferSavingGbp }
        : {}),
      // Owner record of a booking paid at an Empty Run special price (Phase 0).
      ...emptyRunBookingFields,
      // Smart Journey: the agreed pickup time and price. Airport collections keep the flight's
      // landing time as booked; the later meeting time is stored separately.
      ...(smartJourneyCheckout
        ? { tripDate: smartJourneyCheckout.tripDate, tripTime: smartJourneyCheckout.tripTime, smartJourney: smartJourneyCheckout.fields }
        : {}),
    };

    const specialistPayPath = Boolean(
      shortNoticeToken ||
        a2aQuoteToken ||
        personalQuoteCode ||
        quickQuoteId ||
        savedQuoteToken,
    );
    if (
      !specialistPayPath &&
      env.TRACKING_STORE &&
      String(body.paymentMethod ?? "").trim() === PAYMENT_METHOD_DEPOSIT_CASH
    ) {
      const settings = await getBookingSettings(env.TRACKING_STORE);
      if (settings.depositCash.enabled === true) {
        if (body.cashAgreementAccepted !== true) {
          return json(
            {
              error:
                CASH_AGREEMENT_REQUIRED_MESSAGE,
              code: "cash_agreement_required",
            },
            400,
            origin,
          );
        }
        const quote = calculateDepositCashQuote(amount, settings.depositCash);
        if (quote.eligible) {
          depositSnapshot = snapshotDepositCash(quote);
          amount = quote.depositGbp;
        }
      }
    }

    // Deposit now, balance by card link 7 days before (journeys 30+ days ahead).
    if (
      !depositSnapshot &&
      !shortNoticeToken &&
      !a2aQuoteToken &&
      !personalQuoteCode &&
      String(body.paymentMethod ?? "").trim() === PAYMENT_METHOD_DEPOSIT_CARD_BALANCE
    ) {
      if (body.cardBalanceAgreementAccepted !== true) {
        return json(
          { error: CARD_BALANCE_AGREEMENT_REQUIRED_MESSAGE, code: "card_balance_agreement_required" },
          400,
          origin,
        );
      }
      const quote = calculateCardBalanceQuote(amount);
      // Owner can switch the 20% deposit off in the dashboard (15 Nov 2026).
      const cardBalanceSwitchedOn = env.TRACKING_STORE
        ? (await getBookingSettings(env.TRACKING_STORE)).cardBalanceDeposit.enabled === true
        : true;
      if (
        !cardBalanceSwitchedOn ||
        !booking ||
        !quote.eligible ||
        !isCardBalanceDateEligible(booking.tripDate, booking.tripTime)
      ) {
        return json(
          {
            error:
              "A deposit isn't available for this booking. Please choose Pay in Full, or contact us for help.",
            code: "card_balance_unavailable",
          },
          409,
          origin,
        );
      }
      cardBalanceSnapshot = {
        totalFare: quote.totalFare,
        depositGbp: quote.depositGbp,
        balanceGbp: quote.balanceGbp,
        percentUsed: quote.percentUsed,
      };
      amount = quote.depositGbp;
    }
  }

  if (!Number.isFinite(amount) || amount < 1 || amount > 5000) {
    return json({ error: "Invalid payment amount" }, 400, origin);
  }

  if (!description && !shortNoticeToken && !a2aQuoteToken) {
    return json({ error: "Missing payment description" }, 400, origin);
  }

  if (!redirectUrl) {
    return json({ error: "Missing redirect URL" }, 400, origin);
  }

  const ownerClosed = await blockedOwnerNoAvailabilityResponse(env, origin, booking);
  if (ownerClosed) return ownerClosed;
  const availabilityBlocked = await blockedCustomerSmartAvailabilityResponse(
    request,
    env,
    origin,
    booking,
  );
  if (availabilityBlocked) return availabilityBlocked;

  if (!booking) {
    const blockers = getPaymentBookingBlockers(
      (body.booking && typeof body.booking === "object"
        ? (body.booking as Record<string, unknown>)
        : {}) as Parameters<typeof getPaymentBookingBlockers>[0],
    );
    return json(
      {
        error:
          blockers[0] ||
          "Missing customer booking details. Complete name, email, mobile, trip and travel details before starting payment.",
        blockers,
      },
      400,
      origin,
    );
  }

  // Personal-quote payment links: hard-cap at 4 passengers (saloon/estate capacity).
  if (personalQuoteCode && !isValidPersonalQuotePassengerCount(booking.passengers)) {
    return json({ error: PERSONAL_QUOTE_PASSENGER_LIMIT_ERROR }, 400, origin);
  }

  const paymentPricing = await loadOwnerPricingOrDefault(env);
  const bookingRouteKm = Number((booking as { routeDistanceKm?: unknown }).routeDistanceKm);
  const bookingRouteMiles = Number.isFinite(bookingRouteKm) && bookingRouteKm > 0 ? bookingRouteKm * 0.621371 : null;
  if (!quickQuoteId && !a2aQuoteToken && !shortNoticeToken && !personalQuoteCode &&
      publicVehicleRequiresPersonalQuote(booking.vehicle, paymentPricing, false, bookingRouteMiles, Number(booking.passengers))) {
    return json({ error: vehiclePersonalQuoteMessage(booking.vehicle, paymentPricing, bookingRouteMiles), code: MINIBUS_PERSONAL_QUOTE_CODE }, 409, origin);
  }
  const paymentMinibusOn = paymentPricing.minibus.publicEnabled === true;
  if (!quickQuoteId && !isValidPublicPassengerCount(booking.passengers, paymentMinibusOn)) {
    return json(
      {
        error: publicPassengerLimitMessage(paymentMinibusOn),
        code: paymentMinibusOn ? "passenger_limit" : PUBLIC_MINIBUS_UNAVAILABLE_CODE,
      },
      paymentMinibusOn ? 400 : 409,
      origin,
    );
  }
  if (!quickQuoteId && !isValidPublicSuitcaseCount(booking.suitcases, paymentMinibusOn)) {
    return json(
      {
        error: publicSuitcaseLimitMessage(paymentMinibusOn),
        code: paymentMinibusOn ? "luggage_limit" : PUBLIC_MINIBUS_UNAVAILABLE_CODE,
      },
      paymentMinibusOn ? 400 : 409,
      origin,
    );
  }
  if (
    !quickQuoteId &&
    !publicMinibusAllowed(String(booking.vehicle ?? ""), {
      publicMinibusEnabled: paymentMinibusOn,
      ownerMode: false,
    })
  ) {
    return json(
      {
        error: PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE,
        code: PUBLIC_MINIBUS_UNAVAILABLE_CODE,
      },
      409,
      origin,
    );
  }

  if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    return json(
      { error: "Booking store is not configured — cannot start a paid checkout safely" },
      503,
      origin,
    );
  }

  // Hold the promo code for this checkout before any payment page or request exists, so the
  // same code can never be spent by two bookings at once. A short temporary hold is moved to
  // the real checkout / request below; if anything fails in between it simply lapses.
  if (promoTerms && booking.promoCode === promoTerms.code) {
    const tempKey = `pending:${crypto.randomUUID()}`;
    const held = await reservePromoForCheckout(env, {
      code: promoTerms.code,
      emailHash: promoEmailHashForBooking,
      key: tempKey,
      holdMs: 30 * 60_000,
    });
    if (!held) {
      return json(
        { error: promoRejectMessage("redeemed"), code: "promo_rejected", promoReason: "redeemed" },
        409,
        origin,
      );
    }
    promoReservation = { code: promoTerms.code, key: tempKey };
  }

  // Short-notice window: save request — do NOT open SumUp. Luggage quantity does not hold payment.
  if (!shortNoticeToken && !a2aQuoteToken) {
    const notice = await shouldForceShortNotice(env.TRACKING_STORE, booking);
    if (notice.noAvailability) {
      return json(
        {
          error: notice.minibusNotice
            ? MINIBUS_RESOURCE_UNAVAILABLE_MESSAGE
            : availabilityResourceForVehicle(booking.vehicle) === "executive"
              ? EXECUTIVE_RESOURCE_UNAVAILABLE_MESSAGE
              : OWNER_NO_AVAILABILITY_MESSAGE,
          code: OWNER_NO_AVAILABILITY_CODE,
          available: false,
        },
        409,
        origin,
      );
    }
    if (notice.tooSoon) {
      return json(
        {
          error: notice.overnightTooSoon
            ? overnightTooSoonBody()
            : tooSoonRequestBody(notice.minimumShortNoticeLeadHours),
          code: TOO_SOON_BOOKING_CODE,
          minimumShortNoticeLeadHours: notice.minimumShortNoticeLeadHours,
        },
        409,
        origin,
      );
    }
    if (notice.shortNotice) {
      if (offerQuote) {
        // It became a request after the offer was issued: the request keeps the agreed price, once only.
        const taken = await holdOfferForPayment(env, offerQuote);
        if (!taken.ok) return json({ error: taken.error, code: taken.code }, taken.status, origin);
        offerHold = taken.hold;
      }
      let strictRecord: Awaited<ReturnType<typeof createShortNoticeRequest>>["record"] | undefined;
      let holdAttemptStarted = false;
      const closeUnsubmitted = async (): Promise<boolean> => {
        if (!strictRecord) return false;
        const reference = strictRecord.reference;
        try {
          let latest = await getShortNoticeByReference(env.TRACKING_STORE!, reference);
          if (!latest?.cardHoldRequired || !latest.awaitingCardHold) return false;
          if (latest.status === "SHORT_NOTICE_AWAITING_APPROVAL") {
            const at = new Date().toISOString();
            latest = { ...latest, status: "SHORT_NOTICE_EXPIRED", expiryReason: "response_window",
              responseExpiredAt: at, updatedAt: at };
            await saveShortNoticeBooking(env.TRACKING_STORE!, latest);
          } else if (latest.status !== "SHORT_NOTICE_EXPIRED" || latest.expiryReason !== "response_window") return false;
          // A provider POST may have succeeded. Absence of a known id is
          // not unpaid closure; exact pointer recovery/alarm owns this case.
          if (holdAttemptStarted && !latest.cardHold && !latest.cardHoldSetupUncertain) return false;
          const safe = await releaseShortNoticeHoldForReference(env, reference, "hold_setup_failed");
          if (!safe) return false;
          if (promoReservation) await releasePromoForCheckout(env, promoReservation.key);
          await letOfferGo(offerHold);
          return true;
        } catch {
          console.error("Mandatory short-notice request cleanup needs review", reference);
          return false;
        }
      };
      try {
        const created = await createShortNoticeRequest({
          store: env.TRACKING_STORE,
          booking,
          requireTimeBasedCardHold: REQUIRE_NEW_SHORT_NOTICE_CARD,
          amount: Math.round(amount * 100) / 100,
          ...(personalQuoteCode ? { personalQuoteCode } : {}),
          ...(typeof standardWebsiteAmount === "number"
            ? { standardWebsiteAmount }
            : Number.isFinite(clientStandardWebsiteAmount) &&
                clientStandardWebsiteAmount >= 1 &&
                clientStandardWebsiteAmount <= 5000
              ? { standardWebsiteAmount: Math.round(clientStandardWebsiteAmount * 100) / 100 }
              : {}),
        });
        if (created.record.cardHoldRequired) {
          strictRecord = created.record;
          if (personalQuoteCode) {
            const quote = await getPersonalQuoteByCode(env.TRACKING_STORE!, personalQuoteCode);
            const reserved = await getPersonalQuoteReservation(env.TRACKING_STORE!, personalQuoteCode);
            // Compatibility can admit a legacy personal-code page even for
            // a newly issued code. Every strict single-use admission must
            // therefore prove closure of prior retained payment pages.
            if (quote?.singleUse && (isPersonalQuoteReservationActive(reserved) ||
              !await earlierPersonalPaymentSafelyClosed(env.TRACKING_STORE!, personalQuoteCode, apiKey))) {
              await closeUnsubmitted();
              return json({ error: personalQuoteCustomerError("reserved") }, 409, origin);
            }
          }
          if (!env.TRACKING_STORE || !env.QUOTE_LEAD_COORDINATOR || !stripePaymentsActive(env, booking ?? null) ||
            !created.record.shortNoticeExpiresAt || !(Date.parse(created.record.shortNoticeExpiresAt) > Date.now()) ||
            env.STRIPE_SHORT_NOTICE_HOLDS?.trim().toLowerCase() === "false") {
            await closeUnsubmitted();
            return json({ error: SHORT_NOTICE_CARD_REQUIRED_MESSAGE, code: "card_hold_not_started" }, 409, origin);
          }
        }
        if (emptyRunBookingFields.emptyRunSourceBookingId) {
          // Empty Run: the owner is alerted before approving if the source booking is cancelled.
          await indexEmptyRunRequest(env.TRACKING_STORE, emptyRunBookingFields.emptyRunSourceBookingId, created.record.reference);
        }
        if (promoReservation) {
          // Held until the owner decides (or the pickup passes); same customer may move it.
          const target = `sn:${created.record.reference}`;
          await movePromoReservation(env, promoReservation, target, promoHoldUntilPickup(booking));
          if (strictRecord && promoReservation.key !== target) {
            await closeUnsubmitted();
            return json({ error: SHORT_NOTICE_CARD_REQUIRED_MESSAGE, code: "card_hold_not_started" }, 409, origin);
          }
        }
        if (offerHold) {
          const requestKey = `sn:${created.record.reference}`;
          if (!await keepOfferForPayment(offerHold, requestKey)) {
            await closeUnsubmitted();
            return json({ error: OFFER_IN_USE_MESSAGE, code: "offer_in_use" }, 409, origin);
          }
          offerHold = { ...offerHold, key: requestKey };
        }
        const amountLabel = formatPaidAmount(created.record.amount);
        // Shared reservations (Stage 2c): the request holds the time until the owner decides (or
        // the pickup). If the time is already taken, no card is held and the owner is told.
        const snPickupMs = parseLondonLocalDateTime(booking.tripDate, booking.tripTime)?.getTime() ?? Date.now();
        const snReservation = await reserveForCheckout(env as never, {
          booking,
          reference: `${created.record.reference}-HOLD`,
          channel: "short-notice-request",
          stage: "requested",
          holdMinutes: Math.max(5, Math.min(72 * 60, Math.round((snPickupMs - Date.now()) / 60_000) + 60)),
        });
        if (!snReservation.ok) {
          if (strictRecord) {
            await closeUnsubmitted();
            return json({ error: snReservation.message || RESERVATION_TAKEN_MESSAGE, code: "card_hold_not_started" }, 409, origin);
          }
          await notifyOwnerPush(env as never, {
            category: "bookings",
            title: "Request clashes with a booking",
            body: `${created.record.reference}: ${booking.tripDate} ${booking.tripTime} is already reserved. No card was held.`.slice(0, 140),
            url: "/owner/?ui=mobile#bookings",
          }).catch(() => undefined);
        }
        // Stripe: hold the customer's card now; Approve charges it and confirms.
        let cardHoldUrl: string | undefined;
        let cardHoldCheckoutId: string | undefined;
        if (
          snReservation.ok &&
          env.TRACKING_STORE &&
          stripePaymentsActive(env, booking ?? null) &&
          env.STRIPE_SHORT_NOTICE_HOLDS?.trim().toLowerCase() !== "false"
        ) {
          try {
            if (strictRecord) {
              const setup = { ...strictRecord, cardHoldSetupUncertain: true, cardHoldSetupStartedAt: new Date().toISOString() };
              await saveShortNoticeBooking(env.TRACKING_STORE, setup);
              strictRecord = setup;
            }
            holdAttemptStarted = true;
            const hold = await startShortNoticeCardHold({
              store: env.TRACKING_STORE,
              record: strictRecord ?? created.record,
              booking,
              siteOrigin: new URL(redirectUrl).origin,
              description:
                description || `Booking request ${created.record.reference} (held until confirmed)`,
            });
            cardHoldUrl = hold.paymentUrl;
            cardHoldCheckoutId = hold.checkoutId;
          } catch (holdError) {
            if (strictRecord) {
              // A provider timeout might have created a session. Never automatically
              // open another or send the owner an unsecured request.
              await closeUnsubmitted();
              return json({ error: "We couldn't finish the card authorisation. No booking has been requested. Please contact us before trying again.", code: "card_hold_uncertain" }, 502, origin);
            }
            // Legacy/specialist request behavior is unchanged.
            console.error(
              "Short-notice card hold could not start",
              created.record.reference,
              holdError instanceof Error ? holdError.message : "",
            );
          }
        }
        if (strictRecord && !cardHoldUrl) {
          await closeUnsubmitted();
          return json({ error: SHORT_NOTICE_CARD_REQUIRED_MESSAGE, code: "card_hold_not_started" }, 409, origin);
        }
        const luggageCapacity = hasLuggageCapacityHold(created.record.holdReasons);
        const minibusRequest = notice.minibusNotice === true && !luggageCapacity;
        const attemptEmail = buildOwnerPaymentAttemptEmail(booking, {
          amountLabel,
          checkoutId: created.record.reference,
          checkoutReference: luggageCapacity
            ? `CAPACITY · ${created.record.reference}`
            : minibusRequest
              ? `7-SEATER · ${created.record.reference}`
              : `SHORT-NOTICE · ${created.record.reference}`,
        });
        const pickupRemaining = formatHoursUntilPickupLabel(booking.tripDate, booking.tripTime);
        // Card hold started: the owner is only told once the card is actually held
        // (noteShortNoticeHoldAuthorised), so every request he sees is already paid for.
        const deferUntilHeld = Boolean(cardHoldUrl);
        const composeOwnerEmail = (respondBy: string, cardHeldNote: string) => {
          const shortNoticeUrgency =
            created.record.underMinimumNotice && respondBy
              ? `SHORT-NOTICE BOOKING REQUEST\nRespond by ${respondBy}\n\n`
              : "";
          const subject = minibusRequest
            ? `7-Seater availability request — ${created.record.reference}`
            : luggageCapacity && !notice.shortNotice
              ? `New luggage capacity confirmation request — ${created.record.reference}`
              : created.record.underMinimumNotice && respondBy
                ? `SHORT-NOTICE BOOKING REQUEST — respond by ${respondBy}`
                : pickupRemaining && pickupRemaining !== "pickup time has passed"
                  ? `New short-notice booking request — pickup in ${pickupRemaining}`
                  : `New short-notice booking request — ${created.record.reference}`;
          const detailsBody = deferUntilHeld
            ? attemptEmail.body
                .replace(
                  /^A customer entered their details and started online card payment[^\n]*\n/,
                  "A customer sent a short-notice request and their card is now held for the quoted fare.\n",
                )
                .replace(
                  /^Payment is NOT confirmed yet[^\n]*\n/m,
                  "Nothing is charged until you approve. Decline or no answer releases the hold.\n",
                )
            : attemptEmail.body;
          const body =
            `${shortNoticeUrgency}${cardHeldNote}${detailsBody}\n\n` +
            `Action required: ${
              luggageCapacity && !created.record.underMinimumNotice
                ? LUGGAGE_CAPACITY_OWNER_REASON
                : minibusRequest
                  ? "7-SEATER AVAILABILITY REQUEST"
                  : "SHORT-NOTICE BOOKING REQUEST"
            } · Awaiting your decision.\n` +
            (respondBy ? `Respond by ${respondBy}\n` : "") +
            `Status: SHORT_NOTICE_AWAITING_APPROVAL\n` +
            `Quoted price: ${amountLabel}\n` +
            `Passengers: ${booking.passengers}\n` +
            `Large bags: ${formatOwnerLargeBags(booking.suitcases, {
              suitcasesExact: booking.suitcasesExact,
            })}\n` +
            `Vehicle: ${
              String(booking.vehicle ?? "").toLowerCase().includes("minibus")
                ? "7 Seater Minibus"
                : booking.vehicle || "7 Seater Minibus"
            }\n` +
            `Reason: ${
              luggageCapacity
                ? LUGGAGE_CAPACITY_OWNER_REASON
                : minibusRequest
                  ? "7-Seater availability confirmation required"
                  : "Short-notice request"
            }\n` +
            `Pickup remaining: ${pickupRemaining ?? "—"}\n` +
            `Unavailable period: ${notice.blockingPeriodLabel ?? notice.blockingPeriodId ?? "—"}\n` +
            `Under ${notice.minimumNoticeHours}-hour notice: ${notice.underMinimumNotice ? "yes" : "no"}\n` +
            `Open the Owner Dashboard (Booking Availability) to Approve, Offer alternative time, or Decline.` +
            (deferUntilHeld
              ? `\n\nCard held: ${amountLabel} is authorised on the customer's card (not charged yet). ` +
                `Approve → charged and confirmed automatically. ` +
                `Decline or no answer → released, customer pays nothing.`
              : "");
          return { subject, body };
        };
        if (deferUntilHeld) {
          const latest =
            (await getShortNoticeByReference(env.TRACKING_STORE, created.record.reference)) ??
            created.record;
          await saveShortNoticeBooking(env.TRACKING_STORE, {
            ...latest,
            awaitingCardHold: true,
            deferredOwnerEmail: composeOwnerEmail(
              created.record.underMinimumNotice ? "{{RESPOND_BY}}" : "",
              `CARD HELD — ${amountLabel} authorised, not charged yet.\n\n`,
            ),
            updatedAt: new Date().toISOString(),
          });
        } else {
          const respondBy = created.record.shortNoticeExpiresAt
            ? formatLondonClockTime(created.record.shortNoticeExpiresAt)
            : "";
          const ownerEmail = composeOwnerEmail(
            respondBy,
            stripePaymentsActive(env, booking ?? null)
              ? `NO CARD HOLD — the card could not be held, so approving sends the customer a payment link.\n\n`
              : "",
          );
          await trySendOwnerOperationalEmail(env, {
            to: ownerInbox(env),
            subject: ownerEmail.subject,
            body: ownerEmail.body,
          });
          await alertOwnerApprovalRequest(env, created.record).catch(() => undefined);
          if (created.record.underMinimumNotice || luggageCapacity) {
            await sendShortNoticeRequestReceivedEmail(env, created.record);
          }
        }
        return json(
          {
            ok: true,
            shortNotice: true,
            ...(cardHoldUrl ? { cardHoldUrl } : {}),
            ...((strictRecord || singleUsePersonalQuote) && cardHoldCheckoutId ? { checkoutId: cardHoldCheckoutId } : {}),
            luggageCapacity,
            holdReasons: created.record.holdReasons ?? [],
            reference: created.record.reference,
            whatsappUrl: created.whatsappUrl,
            blockingPeriodId: notice.blockingPeriodId,
            blockingPeriodLabel: notice.blockingPeriodLabel,
            underMinimumNotice: Boolean(notice.underMinimumNotice),
            minibusNotice: notice.minibusNotice === true,
            minimumBookingNoticeHours:
              created.record.minimumNoticeHoursApplied ?? notice.minimumNoticeHours,
            minimumNoticeHours:
              created.record.minimumNoticeHoursApplied ?? notice.minimumNoticeHours,
            amount: created.record.amount,
            amountLabel: created.record.amountLabel,
            status: created.record.status,
          },
          200,
          origin,
        );
      } catch (error) {
        if (!holdAttemptStarted && (error instanceof ShortNoticeRevisionUnavailable || error instanceof ShortNoticeRevisionConflict)) {
          if (strictRecord) await closeUnsubmitted();
          else {
            if (promoReservation) await releasePromoForCheckout(env, promoReservation.key);
            await letOfferGo(offerHold);
          }
          return json({ error: SHORT_NOTICE_CARD_REQUIRED_MESSAGE, code: "card_hold_not_started" }, 503, origin);
        }
        if (strictRecord) {
          await closeUnsubmitted();
          return json({ error: holdAttemptStarted
            ? "We couldn't finish the card authorisation. No booking has been requested. Please contact us before trying again."
            : SHORT_NOTICE_CARD_REQUIRED_MESSAGE,
            code: holdAttemptStarted ? "card_hold_uncertain" : "card_hold_not_started" }, holdAttemptStarted ? 502 : 409, origin);
        }
        if (error instanceof OwnerNoAvailabilityError) {
          return json(
            {
              error: error.message || OWNER_NO_AVAILABILITY_MESSAGE,
              code: OWNER_NO_AVAILABILITY_CODE,
              available: false,
            },
            409,
            origin,
          );
        }
        if (error instanceof AvailabilityUnknownError) throw error;
        console.error("Short-notice request failed", error);
        return json(
          {
            error:
              error instanceof Error
                ? error.message
                : "Could not save short-notice booking request",
          },
          502,
          origin,
        );
      }
    }
  }

  try {
    // Hard gate: airport-pickup (and A2A / return airport collection) flight numbers
    // must be present and format-valid before any SumUp checkout is created.
    // Uses address-derived airport context — never client isFromAirport flags alone.
    if (booking?.pickupLabel && booking?.dropoffLabel) {
      const flightAirportCtx = resolvePaymentAirportContextFromAddresses(
        booking.pickupLabel,
        booking.dropoffLabel,
      );
      if (flightAirportCtx.ok) {
        const flightBlockers = getAirportPickupFlightNumberBlockers({
          airportContext: flightAirportCtx.context,
          returnJourney: Boolean(booking.returnJourney),
          flightNumber: booking.flightNumber,
          returnFlightNumber: booking.returnFlightNumber,
          allowMissing: true,
        });
        if (flightBlockers.length > 0) {
          return json(
            {
              error: flightBlockers[0],
              code: "invalid_flight_number",
              blockers: flightBlockers,
            },
            400,
            origin,
          );
        }
      }
    }

    // Always a new reference made here (independent review of #1297, 21 Dec 2026): a reference sent by the browser could
    // name a journey already paid, or another customer's open page, and the reservation ledger keys its holds by it. No
    // page on the website sends one, so nothing legitimate changes.
    const checkoutReference = buildCheckoutReference();
    const returnUrl = new URL("/payments/webhook", request.url).toString();
    const payDescription =
      description ||
      (shortNoticeReference
        ? `Short-notice booking ${shortNoticeReference}`
        : "Airport taxi booking");
    const depositPayDescription = depositSnapshot
      ? `Deposit ${formatPaidAmount(depositSnapshot.onlineAmountPaid)} of ${formatPaidAmount(depositSnapshot.totalFare)} — ${payDescription}`
      : cardBalanceSnapshot
        ? `Deposit ${formatPaidAmount(cardBalanceSnapshot.depositGbp)} of ${formatPaidAmount(cardBalanceSnapshot.totalFare)} — ${payDescription}`
        : payDescription;
    const sumUpDescription = buildSumUpCheckoutDescription(
      depositPayDescription,
      booking,
      checkoutReference,
    );

    // Single-use personal quotes: short-lived KV reservation before SumUp create.
    // Does not permanently consume the quote (finalize still marks used).
    let personalQuoteReservationAttemptId: string | undefined;
    if (personalQuoteCode) {
      const quoteRecord = await getPersonalQuoteByCode(env.TRACKING_STORE, personalQuoteCode);
      if (quoteRecord?.singleUse) {
        const existingReservation = await getPersonalQuoteReservation(
          env.TRACKING_STORE,
          personalQuoteCode,
        );
        if (isPersonalQuoteReservationActive(existingReservation) && existingReservation) {
          const reservedCheckoutId = existingReservation.checkoutId?.trim() ?? "";
          if (reservedCheckoutId && existingReservation.paymentUrl) {
            try {
              const existingCheckout = await getSumUpCheckout(apiKey, reservedCheckoutId);
              if (isSumUpCheckoutPaid(existingCheckout)) {
                return json(
                  { error: personalQuoteCustomerError("already_used") },
                  409,
                  origin,
                );
              }
              // Reuse the unpaid checkout for this quote — do not create a second SumUp.
              return json(
                {
                  ok: true,
                  paymentUrl: existingReservation.paymentUrl,
                  checkoutId: reservedCheckoutId,
                  checkoutReference:
                    existingReservation.checkoutReference ||
                    (await getPendingCheckout(env.TRACKING_STORE, reservedCheckoutId))
                      ?.checkoutReference,
                  ...(shortNoticeReference ? { shortNoticeReference } : {}),
                  personalQuoteReuse: true,
                },
                200,
                origin,
              );
            } catch {
              // SumUp lookup failed — still reuse stored payment URL if we have it.
              return json(
                {
                  ok: true,
                  paymentUrl: existingReservation.paymentUrl,
                  checkoutId: reservedCheckoutId,
                  checkoutReference: existingReservation.checkoutReference,
                  ...(shortNoticeReference ? { shortNoticeReference } : {}),
                  personalQuoteReuse: true,
                },
                200,
                origin,
              );
            }
          }
          return json(
            { error: personalQuoteCustomerError("reserved") },
            409,
            origin,
          );
        }

        const acquired = await tryAcquirePersonalQuoteReservation(
          env.TRACKING_STORE,
          personalQuoteCode,
          { checkoutReference },
        );
        if (!acquired.ok) {
          if (acquired.reservation.checkoutId && acquired.reservation.paymentUrl) {
            try {
              const existingCheckout = await getSumUpCheckout(
                apiKey,
                acquired.reservation.checkoutId,
              );
              if (!isSumUpCheckoutPaid(existingCheckout)) {
                return json(
                  {
                    ok: true,
                    paymentUrl: acquired.reservation.paymentUrl,
                    checkoutId: acquired.reservation.checkoutId,
                    checkoutReference: acquired.reservation.checkoutReference,
                    ...(shortNoticeReference ? { shortNoticeReference } : {}),
                    personalQuoteReuse: true,
                  },
                  200,
                  origin,
                );
              }
            } catch {
              // fall through to reserved error
            }
          }
          return json({ error: acquired.message }, 409, origin);
        }
        personalQuoteReservationAttemptId = acquired.reservation.attemptId;
      }
    }

    // The 10% offer (#1407): taken now, straight before the time is reserved and the page is made.
    if (offerQuote) {
      const taken = await holdOfferForPayment(env, offerQuote);
      if (!taken.ok) return json({ error: taken.error, code: taken.code }, taken.status, origin);
      offerHold = taken.hold;
    }

    timing.validation = performance.now() - preparationStarted;
    // An approved short-notice request being paid now: its request hold makes way for this payment.
    if (shortNoticeReference && booking) {
      if (strictShortNoticePayment) {
        if (!await releaseStrictUnpaidCheckout(env as never, `${shortNoticeReference}-HOLD`, "short-notice approved, paying by link")) {
          return json({ error: "The original booking time is still being checked. Please try again.", code: "reservation_unavailable" }, 409, origin);
        }
      } else await releaseCheckout(env as never, `${shortNoticeReference}-HOLD`, "short-notice approved, paying by link");
    }
    // Shared reservations (Stage 2c): claim the driver's and vehicle's time before any payment page
    // exists. Off in production until approved; when enforced, no page is created without a claim.
    const reservationRequest = booking
      ? {
          booking,
          reference: checkoutReference,
          channel: smartJourneyCheckout ? "smart-journey" : shortNoticeToken ? "short-notice" : personalQuoteCode ? "personal-quote" : quickQuoteId ? "quick-quote" : savedQuoteToken ? "saved-quote" : a2aQuoteToken ? "a2a" : "website",
          ...(smartJourneyCheckout ? { smartJourney: smartJourneyCheckout.claim, interval: smartJourneyCheckout.interval } : {}),
          // The same customer's own earlier unpaid page(s) this payment replaces: their holds make way (17 Dec 2026).
          ...(!smartJourneyCheckout && !shortNoticeToken && !personalQuoteCode && !quickQuoteId && !savedQuoteToken && !a2aQuoteToken
            ? {
                replacesReferences: await replaceableCheckoutReferences(env.TRACKING_STORE, {
                  booking: booking as never,
                  clientPreviousCheckoutId: String(body.supersedesCheckoutId ?? "").trim() || null,
                }),
              }
            : {}),
        }
      : null;
    const reservation = booking
      ? await reserveForCheckout(env as never, reservationRequest!)
      : null;
    if (reservation && !reservation.ok) {
      await letOfferGo(offerHold);
      if (personalQuoteCode && personalQuoteReservationAttemptId) {
        await clearPersonalQuoteReservation(env.TRACKING_STORE, personalQuoteCode, { attemptId: personalQuoteReservationAttemptId });
      }
      return json({ error: reservation.message, code: reservation.code === "offer_taken" || reservation.code === "offer_changed" ? "smart_journey_unavailable" : "reservation_unavailable" }, 409, origin);
    }
    const reservedPageSeconds = reservation?.ok && reservation.payableMinutes ? reservation.payableMinutes * 60 : undefined;
    const sumupStarted = performance.now();
    let checkout: Awaited<ReturnType<typeof createSumUpHostedCheckout>>;
    let checkoutPayableUntilMs: number | null = null;
    let stripeHold = false;
    try {
      if (stripePaymentsActive(env, booking ?? null)) {
        // Hold only full online payments for journeys inside the card-hold window.
        stripeHold =
          !depositSnapshot &&
          !cardBalanceSnapshot &&
          shouldUseStripeHold({
            enabled: env.STRIPE_HOLDS_ENABLED?.trim().toLowerCase() !== "false",
            lastPickupAt: lastPickupAtForBooking(booking),
            firstPickupAt: firstPickupAtForBooking(booking),
          });
        const stripeCheckout = await createStripeCheckoutSession({
          amount: Math.round(amount * 100) / 100,
          description: sumUpDescription,
          checkoutReference,
          returnUrl: redirectUrl,
          customerEmail: booking?.customerEmail,
          manualCapture: stripeHold,
          siteOrigin: new URL(redirectUrl).origin,
          ...(reservedPageSeconds ? { expiresInSeconds: reservedPageSeconds } : {}),
        });
        checkoutPayableUntilMs = stripeCheckout.expiresAtMs ?? null;
        checkout = {
          checkoutId: stripeCheckout.checkoutId,
          paymentUrl: stripeCheckout.paymentUrl,
          checkoutReference: stripeCheckout.checkoutReference,
          createdAt: stripeCheckout.createdAt,
        };
      } else {
        checkout = await createSumUpHostedCheckout(apiKey, merchantCode, {
          amount: Math.round(amount * 100) / 100,
          description: sumUpDescription,
          checkoutReference,
          redirectUrl,
          returnUrl,
        });
      }
    } catch (error) {
      if (personalQuoteCode && personalQuoteReservationAttemptId) {
        await clearPersonalQuoteReservation(env.TRACKING_STORE, personalQuoteCode, {
          attemptId: personalQuoteReservationAttemptId,
        });
      }
      if (reservation?.ok) await releaseCheckout(env as never, checkoutReference, "payment page not created", undefined, { onlyIfHeld: true });
      throw error;
    }
    // The hold is tied to the page. If it was released while the page was being made (time paid for by another booking,
    // or an owner's journey added over it, closes the unpaid holds there), the page is closed at once and never handed
    // out, as for a quotation's page (review of #1246): otherwise it could be paid with nothing holding the time. The
    // customer is told the time is no longer available. Enforced only: watch-only never refuses or closes a page.
    const pageHeld = reservation?.ok ? await attachCheckoutChecked(env as never, reservation, checkout.checkoutId, checkoutPayableUntilMs) : true;
    // A discounted page is closed in any mode (pilot emergency stop, #1227): the stop must hold even if a discounted
    // page could ever be made without enforcement.
    if (!pageHeld && reservation?.ok && (reservation.mode === "enforce" || smartJourneyCheckout)) {
      if (isStripeCheckoutId(checkout.checkoutId)) await expireStripeCheckoutSession(checkout.checkoutId).catch(() => undefined);
      await releaseCheckout(env as never, checkoutReference, smartJourneyCheckout ? "discounted page closed: hold released while it was made" : "payment page closed: its hold was released while it was made", undefined, { onlyIfHeld: true });
      if (personalQuoteCode && personalQuoteReservationAttemptId) {
        await clearPersonalQuoteReservation(env.TRACKING_STORE, personalQuoteCode, { attemptId: personalQuoteReservationAttemptId });
      }
      await letOfferGo(offerHold);
      return json(
        smartJourneyCheckout ? { error: SJ_OFFER_GONE_MESSAGE, code: "smart_journey_unavailable" } : { error: RESERVATION_TAKEN_MESSAGE, code: "reservation_unavailable" },
        409,
        origin,
      );
    }

    if (offerHold && !await keepOfferForPayment(offerHold, checkout.checkoutId)) {
      // Another request holds the offer now: this page is closed and never handed out.
      if (isStripeCheckoutId(checkout.checkoutId)) await expireStripeCheckoutSession(checkout.checkoutId).catch(() => undefined);
      if (reservation?.ok) await releaseCheckout(env as never, checkoutReference, "payment page closed: its 10% offer is on another page", undefined, { onlyIfHeld: true });
      return json({ error: OFFER_IN_USE_MESSAGE, code: "offer_in_use" }, 409, origin);
    }
    if (offerHold) offerHold = { ...offerHold, key: checkout.checkoutId };

    timing.sumup = performance.now() - sumupStarted;
    const persistenceStarted = performance.now();

    if (promoReservation) {
      await movePromoReservation(
        env,
        promoReservation,
        checkout.checkoutId,
        stripeHold ? promoHoldUntilPickup(booking) : new Date(Date.now() + PROMO_RESERVATION_MS),
      );
    }

    if (personalQuoteCode && personalQuoteReservationAttemptId) {
      await bindPersonalQuoteReservationCheckout(
        env.TRACKING_STORE,
        personalQuoteCode,
        personalQuoteReservationAttemptId,
        checkout.checkoutId,
        {
          checkoutReference: checkout.checkoutReference,
          paymentUrl: checkout.paymentUrl,
        },
      );
    }

    await savePendingCheckout(env.TRACKING_STORE, {
      checkoutId: checkout.checkoutId,
      checkoutReference: checkout.checkoutReference,
      amount: Math.round(amount * 100) / 100,
      // Road times measured for the hold are kept, so the payment confirms the same reservation (19 Dec 2026).
      booking: withHoldRoadTimes(booking, reservation),
      createdAt: new Date().toISOString(),
      ...(shortNoticeCheckoutAdmittedAt
        ? { checkoutStartedAt: shortNoticeCheckoutAdmittedAt }
        : {}),
      ...(shortNoticeToken
        ? { shortNoticeToken, shortNoticeReference }
        : {}),
      ...(a2aQuoteToken ? { a2aQuoteToken, a2aQuoteReference } : {}),
      ...(personalQuoteCode ? { personalQuoteCode } : {}),
      ...(quickQuoteId ? { quickQuoteId } : {}),
      ...(savedQuoteToken ? { savedQuoteToken, savedQuoteReference } : {}),
      ...(returnOfferToken && returnOfferOriginalPaymentReference
        ? { returnOfferToken, returnOfferOriginalPaymentReference }
        : {}),
      ...(typeof standardWebsiteAmount === "number" ? { standardWebsiteAmount } : {}),
      ...(typeof personalQuotedAmount === "number"
        ? { personalQuotedAmount }
        : personalQuoteCode
          ? { personalQuotedAmount: Math.round(amount * 100) / 100 }
          : {}),
      ...(depositSnapshot
        ? {
            paymentMethod: PAYMENT_METHOD_DEPOSIT_CASH,
            totalFare: depositSnapshot.totalFare,
            onlineAmountPaid: depositSnapshot.onlineAmountPaid,
            cashBalanceDue: depositSnapshot.cashBalanceDue,
            depositPercentUsed: depositSnapshot.depositPercentUsed,
            depositMinimumUsed: depositSnapshot.depositMinimumUsed,
          }
        : cardBalanceSnapshot
          ? {
              paymentMethod: PAYMENT_METHOD_DEPOSIT_CARD_BALANCE,
              totalFare: cardBalanceSnapshot.totalFare,
              onlineAmountPaid: cardBalanceSnapshot.depositGbp,
              cashBalanceDue: 0,
              cardBalanceDue: cardBalanceSnapshot.balanceGbp,
              depositPercentUsed: cardBalanceSnapshot.percentUsed,
            }
          : {
              paymentMethod: PAYMENT_METHOD_FULL_ONLINE,
              totalFare: Math.round(amount * 100) / 100,
              onlineAmountPaid: Math.round(amount * 100) / 100,
              cashBalanceDue: 0,
            }),
    });

    // Empty Run: remember which source booking this special-price payment rests on, so the
    // payment page can be closed at once if that booking is cancelled.
    if (emptyRunBookingFields.emptyRunSourceBookingId) {
      await indexEmptyRunCheckout(env.TRACKING_STORE, emptyRunBookingFields.emptyRunSourceBookingId, checkout.checkoutId);
    }

    // A newer payment for a changed booking closes the customer's earlier unpaid payment
    // page, so an old link can never be paid at the old price (plain website bookings only).
    if (stripePaymentsActive(env, booking ?? null)) {
      const replaced = await supersedeEarlierCheckouts(env.TRACKING_STORE, {
        newCheckoutId: checkout.checkoutId,
        clientPreviousCheckoutId: String(body.supersedesCheckoutId ?? "").trim() || null,
      });
      // Shared reservations (Stage 2c): a page that was just closed unpaid no longer holds its time.
      // Without this the customer's own replaced page counts against their new one for 45 minutes.
      for (const oldReference of replaced.supersededReferences) {
        // Only pages the supersede step actually closed, and only while unpaid: a page paid in a race keeps its time.
        await releaseCheckout(env as never, oldReference, "replaced by the customer's newer payment page", undefined, { onlyIfHeld: true });
      }
      // Watch-only: if the new page could not be recorded because of the page it replaced, record it now.
      if (replaced.supersededReferences.length && reservationRequest && reservation?.ok && reservation.mode === "shadow" && !reservation.keys.length) {
        // Quiet: the first attempt already logged the would-be refusal, so the watch-only log counts it once.
        const again = await reserveForCheckout(env as never, reservationRequest, () => undefined).catch(() => null);
        if (again?.ok) await attachCheckout(env as never, again, checkout.checkoutId, checkoutPayableUntilMs);
      }
    }

    if (quickQuoteId) {
      await markQuickQuoteCheckout(env.TRACKING_STORE, quickQuoteId, {
        checkoutId: checkout.checkoutId,
        checkoutReference: checkout.checkoutReference,
        paymentUrl: checkout.paymentUrl,
        ...(closedOfferCheckoutId ? { replacesClosedCheckoutId: closedOfferCheckoutId } : {}),
      });
    }

    if (shortNoticeToken) {
      const sn = await getShortNoticeByToken(env.TRACKING_STORE, shortNoticeToken);
      if (sn) {
        await saveShortNoticeBooking(env.TRACKING_STORE, {
          ...sn,
          checkoutId: checkout.checkoutId,
          checkoutReference: checkout.checkoutReference,
          paymentUrl: checkout.paymentUrl,
          checkoutStartedAt: shortNoticeCheckoutAdmittedAt ?? sn.checkoutStartedAt,
          ...(checkout.createdAt ? { sumUpCheckoutCreatedAt: checkout.createdAt } : {}),
          updatedAt: new Date().toISOString(),
        });
      }
    }

    if (a2aQuoteToken) {
      const aq = await getA2aQuoteByToken(env.TRACKING_STORE, a2aQuoteToken);
      if (aq) {
        await saveA2aQuoteRequest(env.TRACKING_STORE, {
          ...aq,
          booking,
          checkoutId: checkout.checkoutId,
          checkoutReference: checkout.checkoutReference,
          paymentUrl: checkout.paymentUrl,
          updatedAt: new Date().toISOString(),
        });
      }
    }

    // Always notify the owner with contact details when SumUp opens — payment may fail.
    const amountLabel = formatPaidAmount(Math.round(amount * 100) / 100);
    const attemptEmail = buildOwnerPaymentAttemptEmail(booking, {
      amountLabel,
      checkoutId: checkout.checkoutId,
      checkoutReference: checkout.checkoutReference,
    });
    timing.persistence = performance.now() - persistenceStarted;
    const pendingStore = env.TRACKING_STORE;
    const notifyOwner = async () => {
      try {
        const attemptSend = await trySendOwnerOperationalEmail(env, {
          to: ownerInbox(env),
          subject: attemptEmail.subject,
          body: attemptEmail.body,
        });
        if (attemptSend.sent) {
          await patchPendingCheckout(pendingStore, checkout.checkoutId, {
            attemptEmailSentAt: new Date().toISOString(),
          });
        } else {
          console.error("Owner payment-attempt email failed");
        }
      } catch {
        console.error("Owner payment-attempt email failed");
      }
    };
    // Pending payment is durable before scheduling this non-payment side effect.
    // Cloudflare keeps waitUntil work alive after the checkout response is sent.
    if (ctx) ctx.waitUntil(notifyOwner());
    else await notifyOwner();

    return json(
      {
        ok: true,
        paymentUrl: checkout.paymentUrl,
        checkoutId: checkout.checkoutId,
        checkoutReference: checkout.checkoutReference,
        // Emitted only after savePendingCheckout succeeds above. The browser
        // uses this explicit persistence acknowledgement as its conversion gate.
        bookingSaved: true,
        bookingReference: checkout.checkoutReference,
        amount: Math.round(amount * 100) / 100,
        ownerAttemptEmailQueued: Boolean(ctx),
        ...(stripePaymentsActive(env, booking ?? null)
          ? { paymentProvider: "stripe", cardHold: stripeHold }
          : {}),
        ...(shortNoticeReference ? { shortNoticeReference } : {}),
      },
      200,
      origin,
    );
  } catch (error) {
    console.error(
      stripePaymentsActive(env, booking ?? null) ? "Stripe checkout failed" : "SumUp checkout failed",
      error instanceof Error ? error.message : "",
    );
    // No page address reached the customer, so nothing can be paid on it: their 10% offer is free to use again.
    await letOfferGo(offerHold);
    return json({ error: "Could not create the card payment" }, 502, origin);
  }
}

/**
 * SumUp server-to-server callback (return_url).
 * Finalises using server-stored customer email/mobile so the owner is notified
 * even if the customer never returns to /booking-confirmed/.
 */
async function parseWebhookPayload(request: Request): Promise<unknown> {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();

  if (contentType.includes("application/x-www-form-urlencoded")) {
    try {
      const form = await request.formData();
      const asObject: Record<string, unknown> = {};
      form.forEach((value, key) => {
        asObject[key] = typeof value === "string" ? value : String(value);
      });
      if (typeof asObject.payload === "string") {
        try {
          asObject.payload = JSON.parse(asObject.payload);
        } catch {
          // keep raw string
        }
      }
      return asObject;
    } catch {
      return null;
    }
  }

  const raw = await request.text().catch(() => "");
  if (!raw.trim()) {
    return null;
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    // Some gateways POST a bare checkout id.
    return raw.trim();
  }
}

async function handlePaymentWebhookRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  let payload: unknown = null;
  try {
    payload = await parseWebhookPayload(request);
    console.log("SumUp payment webhook", payload);
  } catch {
    // Ignore malformed bodies — still acknowledge so SumUp does not retry/timeout.
  }

  const checkoutId = extractCheckoutIdFromRequest(request, payload);
  if (checkoutId && isStripeCheckoutId(checkoutId) && env.TRACKING_STORE) {
    // Short-notice card hold: authorised only — never confirm the booking here.
    const pendingHold = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
    if (pendingHold?.checkoutKind === "short-notice-hold") {
      try {
        await noteShortNoticeHoldAuthorised({
          store: env.TRACKING_STORE,
          pending: pendingHold,
          emailOwner: async (subject, body) => {
            await trySendOwnerOperationalEmail(env, { to: ownerInbox(env), subject, body });
          },
          sendCustomerRequestReceived: async (record) => {
            if (record.underMinimumNotice || hasLuggageCapacityHold(record.holdReasons)) {
              await sendShortNoticeRequestReceivedEmail(env, record);
            }
          },
          alertOwner: (record) => alertOwnerApprovalRequest(env, record),
        });
      } catch (error) {
        console.error("Short-notice hold webhook failed", error instanceof Error ? error.message : "");
        return json({ ok: false }, 503, origin);
      }
      return json({ ok: true, shortNoticeHold: true }, 200, origin);
    }
  }
  if (checkoutId) {
    const meetGreetWebhook = await confirmMeetGreetWebhook(env, checkoutId);
    if (meetGreetWebhook === "retry") return json({ ok: false }, 503, origin);
    if (meetGreetWebhook === "done") return json({ ok: true }, 200, origin);
    const balanceWebhook = await confirmCardBalanceWebhook(env, checkoutId);
    if (balanceWebhook === "retry") return json({ ok: false }, 503, origin);
    if (balanceWebhook === "done") return json({ ok: true }, 200, origin);
    const tipWebhook = await confirmJourneyTipWebhook(env, checkoutId);
    if (tipWebhook === "retry") {
      return json({ ok: false }, 503, origin);
    }
    if (tipWebhook === "done") {
      return json({ ok: true }, 200, origin);
    }
  }
  if (checkoutId && pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    try {
      const booking = await resolveBookingForCheckout(env, checkoutId, null);
      if (booking) {
        const result = await finalizePaidCheckout({
          env,
          checkoutId,
          booking,
          logPaidBookingCalendar,
        });
        if (result.ok) {
          // Paid path handled (or already finalized).
          await recordStripeHoldSafely(env, checkoutId, booking);
        } else if (result.error?.includes("not been completed")) {
          // Payment still pending or failed — if SumUp shows a terminal failure, email owner.
          const apiKey = env.SUMUP_API_KEY?.trim() ?? "";
          if (apiKey) {
            try {
              const checkout = await getSumUpCheckout(apiKey, checkoutId);
              const status = String(checkout.status ?? "").toUpperCase();
              const failedStatuses = new Set([
                "FAILED",
                "EXPIRED",
                "CANCELLED",
                "CANCELED",
                "DECLINED",
              ]);
              if (!isSumUpCheckoutPaid(checkout) && failedStatuses.has(status)) {
                const pending = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
                if (pending?.personalQuoteCode) {
                  await clearPersonalQuoteReservation(
                    env.TRACKING_STORE,
                    pending.personalQuoteCode,
                    { checkoutId },
                  );
                }
                await releasePromoForCheckout(env, checkoutId);
                if (!pending?.unsuccessfulEmailSentAt) {
                  const amountLabel = formatPaidAmount(pending?.amount ?? checkout.amount ?? 0);
                  const unsuccessful = buildOwnerPaymentUnsuccessfulEmail(booking, {
                    amountLabel,
                    checkoutId,
                    checkoutReference: pending?.checkoutReference ?? checkout.checkout_reference,
                    sumUpStatus: status,
                  });
                  const send = await trySendOwnerOperationalEmail(env, {
                    to: ownerInbox(env),
                    subject: unsuccessful.subject,
                    body: unsuccessful.body,
                  });
                  if (send.sent) {
                    await patchPendingCheckout(env.TRACKING_STORE, checkoutId, {
                      unsuccessfulEmailSentAt: new Date().toISOString(),
                    });
                  }
                }
              }
            } catch (lookupError) {
              console.error("SumUp webhook unsuccessful lookup failed", lookupError);
            }
          }
        } else if (result.error) {
          console.error("SumUp webhook finalize failed", result.error);
        }
      } else if (isStripeCheckoutId(checkoutId)) {
        // No pending record: may be a bespoke quotation whose session was created
        // just before a crash. Identified by its client reference; recorded and
        // sent to owner review. Returns false (no-op) for anything else.
        await handleOrphanBespokePayment(env, { logPaidBookingCalendar }, checkoutId);
      }
    } catch (error) {
      console.error("SumUp webhook finalize threw", error);
    }
  }

  return json({ ok: true }, 200, origin);
}

async function handlePaymentConfirmRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  let body: Record<string, unknown>;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const checkoutId = String(body.checkoutId ?? body.checkout_id ?? "").trim();
  const apiKey = env.SUMUP_API_KEY?.trim() ?? "";

  if (!apiKey && !(isStripeCheckoutId(checkoutId) && env.STRIPE_SECRET_KEY?.trim())) {
    return json({ error: "Payment is not configured" }, 503, origin);
  }
  if (isStripeCheckoutId(checkoutId) && env.TRACKING_STORE) {
    const pendingHold = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
    if (pendingHold?.checkoutKind === "short-notice-hold") {
      return json(
        { error: "This card hold confirms when the booking is approved.", shortNoticeHold: true },
        409,
        origin,
      );
    }
  }
  const clientBooking = parsePaidBookingDetails(body);
  const booking = checkoutId
    ? await resolveBookingForCheckout(env, checkoutId, clientBooking)
    : clientBooking;

  if (!checkoutId) {
    return json({ error: "Missing checkoutId." }, 400, origin);
  }

  if (!booking) {
    return json(
      {
        error:
          "Missing booking details for this checkout (customer email and mobile are required). If you just paid, wait a moment and refresh — or contact us with your payment reference.",
      },
      400,
      origin,
    );
  }

  try {
    const result = await finalizePaidCheckout({
      env,
      checkoutId,
      booking,
      logPaidBookingCalendar,
    });

    if (result.ok) {
      await recordStripeHoldSafely(env, checkoutId, booking);
    }

    if (!result.ok) {
      const status = result.error?.includes("not been completed") ? 402 : 502;
      return json(
        {
          error: result.error || "Could not confirm payment",
        },
        status,
        origin,
      );
    }

    return json(
      {
        ok: true,
        paid: true,
        amountPaid: result.amountPaid,
        paymentReference: result.paymentReference,
        ...(result.customerReference ? { customerReference: result.customerReference } : {}),
        emailSent: result.emailSent,
        customerEmailSent: result.customerEmailSent,
        ownerEmailSent: result.ownerEmailSent,
        ...(result.emailWarning ? { emailWarning: result.emailWarning } : {}),
        calendarLogged: result.calendarLogged,
        calendarEvents: result.calendarEvents,
        ...(result.calendarWarning ? { calendarWarning: result.calendarWarning } : {}),
        trackingCreated: result.trackingCreated,
        ...(result.trackUrl ? { trackUrl: result.trackUrl } : {}),
        ...(result.alreadyFinalized ? { alreadyFinalized: true } : {}),
        ...(result.purchase ? { purchase: result.purchase } : {}),
        ...(result.amendmentTopUp
          ? {
              amendmentTopUp: true,
              bookingPaymentReference: result.bookingPaymentReference,
              manageBookingPath: result.manageBookingPath || "/manage-booking/",
              ...(result.amendmentBooking ? { booking: result.amendmentBooking } : {}),
            }
          : {}),
      },
      200,
      origin,
    );
  } catch (error) {
    console.error("Payment confirmation failed", error);
    const detail = error instanceof Error ? error.message : "Unknown payment confirmation error";
    return json(
      {
        error: "Could not confirm payment",
        detail,
      },
      502,
      origin,
    );
  }
}

async function handleFlightLookupRequest(
  url: URL,
  env: Env,
  origin: string | null,
): Promise<Response> {
  try {
    const flightNumber = url.searchParams.get("flight")?.trim() ?? "";
    const tripDate = url.searchParams.get("date")?.trim() ?? "";
    const airportCode = url.searchParams.get("airport")?.trim().toUpperCase() ?? "";
    const directionParam = url.searchParams.get("direction")?.trim() ?? "from-airport";
    const direction: TripDirection =
      directionParam === "to-airport" ? "to-airport" : "from-airport";

    const airportNames: Record<string, string> = {
      BFS: "Belfast International",
      BHD: "George Best Belfast City",
      DUB: "Dublin Airport",
      LDY: "City of Derry",
    };

    // configured=false while flight data lookups are off, so every caller (including
    // pages still cached in a browser) treats the missing check as soft and never blocks.
    const configured =
      FLIGHT_DATA_LOOKUPS_ENABLED && Boolean(env.AERODATABOX_RAPIDAPI_KEY?.trim());
    // Lookups off: answer before the edge cache, so earlier cached verification
    // results (verified / not found) are never served, and nothing new is cached.
    if (!FLIGHT_DATA_LOOKUPS_ENABLED) {
      return json(
        {
          ok: false,
          error: "Flight number noted. You can continue with your booking.",
          code: "api_unavailable",
          configured: false,
        },
        503,
        origin,
      );
    }
    const flightCache = (caches as unknown as { default: Cache }).default;
    const cacheKey = new Request(url.toString(), { method: "GET" });
    const cached = await flightCache.match(cacheKey);
    if (cached) {
      const cachedBody = (await cached.json()) as { code?: string; ok?: boolean };
      if (cachedBody.code !== "rate_limited") {
        return json(cachedBody, cached.status, origin);
      }
    }

    const result = await lookupFlight(env.AERODATABOX_RAPIDAPI_KEY, {
      flightNumber,
      tripDate,
      airportCode,
      airportName: airportNames[airportCode] ?? airportCode,
      direction,
    });

    if (!result.ok) {
      const status =
        result.code === "api_unavailable" || result.code === "rate_limited" ? 503 : 404;
      const responseBody = {
        ok: false,
        error: result.error,
        code: result.code,
        configured: result.code === "rate_limited" ? false : configured,
      };

      if (result.code !== "rate_limited") {
        const response = json(responseBody, status, origin);
        await flightCache.put(
          cacheKey,
          new Response(JSON.stringify(responseBody), {
            status,
            headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" },
          }),
        );
        return response;
      }

      return json(responseBody, status, origin);
    }

    const responseBody = {
      ok: true,
      flight: result.flight,
      configured,
    };
    const response = json(responseBody, 200, origin);
    await flightCache.put(
      cacheKey,
      new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" },
      }),
    );
    return response;
  } catch (error) {
    console.error("Flight lookup failed", error);
    return json(
      {
        ok: false,
        error:
          "Flight verification hit a temporary error. You can still enter your flight number and continue.",
        code: "upstream_error",
        configured: false,
      },
      503,
      origin,
    );
  }
}

// ---------------------------------------------------------------------------
// Stripe (Checkout Sessions + Elements). New website bookings use Stripe only
// when PAYMENT_PROVIDER=stripe and STRIPE_SECRET_KEY is set; otherwise SumUp.
// ---------------------------------------------------------------------------

/**
 * Which bookings go to Stripe:
 * - PAYMENT_PROVIDER=stripe-test → only bookings whose customer email is in
 *   STRIPE_TEST_EMAILS (owner testing on the live site; customers keep SumUp).
 * - PAYMENT_PROVIDER=stripe → every booking, but only with a LIVE key, so a
 *   test key can never take real customers' bookings.
 * - anything else → SumUp.
 * Without a booking (early gate), "could this request use Stripe at all".
 */
function stripePaymentsActive(env: Env, booking?: { customerEmail?: string } | null): boolean {
  return stripeActiveFor(env, booking === undefined ? undefined : (booking?.customerEmail ?? null));
}

/** On-site payment page: swap a Checkout Session id for its client secret. */
async function handleStripeSessionRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, origin);
  const publishableKey = cleanSecretValue(env.STRIPE_PUBLISHABLE_KEY);
  if (!env.STRIPE_SECRET_KEY?.trim() || !publishableKey) {
    return json({ error: "Card payment is not available right now", code: "not_configured" }, 503, origin);
  }
  const checkoutId = new URL(request.url).searchParams.get("checkout")?.trim() ?? "";
  if (!isStripeCheckoutId(checkoutId)) {
    return json({ error: "Invalid payment link", code: "invalid" }, 400, origin);
  }
  try {
    const session = await retrieveStripeCheckoutSession(checkoutId);
    const pi = session.payment_intent && typeof session.payment_intent === "object"
      ? session.payment_intent
      : null;
    const base = {
      amount: typeof session.amount_total === "number" ? session.amount_total / 100 : null,
      currency: (session.currency ?? "gbp").toUpperCase(),
      reference: session.client_reference_id ?? "",
      cardHold:
        pi?.capture_method === "manual" || session.metadata?.hold_kind === SHORT_NOTICE_HOLD_KIND,
      holdKind: session.metadata?.hold_kind === SHORT_NOTICE_HOLD_KIND ? "short_notice" : null,
    };
    if (session.status === "complete") {
      return json({ ...base, status: "complete" }, 200, origin);
    }
    if (session.status !== "open" || !session.client_secret) {
      return json({ ...base, status: "expired", code: "expired" }, 410, origin);
    }
    // 30-minute payment window (21 Dec 2026): "reservedUntil" only when this page's own reservation is genuinely
    // held on every leg (enforced). Not for short-notice card holds, which wait for the owner's decision.
    let reservedUntil: string | null = null;
    if (!base.holdKind && session.client_reference_id && env.TRACKING_STORE) {
      try {
        const pending = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
        if (pending && !pending.isRefundTest && pending.checkoutKind !== "short-notice-hold") {
          const st = await checkoutReservationStatus(env as never, { reference: session.client_reference_id, checkoutId, booking: pending.booking });
          const untilMs = reservedUntilForPage({ status: st, stripeExpiresAtMs: typeof session.expires_at === "number" ? session.expires_at * 1000 : null, nowMs: Date.now() });
          if (untilMs) reservedUntil = new Date(untilMs).toISOString();
        }
      } catch (error) {
        console.warn("Reservation status lookup failed", error instanceof Error ? error.message : "");
      }
    }
    return json(
      { ...base, status: "open", clientSecret: session.client_secret, publishableKey, reservedUntil },
      200,
      origin,
    );
  } catch (error) {
    console.error("Stripe session lookup failed", error instanceof Error ? error.message : "");
    return json({ error: "We couldn't open this payment link", code: "lookup_failed" }, 502, origin);
  }
}

/**
 * Stripe webhook. Verifies the signature, then runs the same finalisation as
 * the SumUp callback (emails, calendar, tracking, holds) for the session id.
 */
async function handleStripeWebhookRequest(request: Request, env: Env): Promise<Response> {
  const secret = cleanSecretValue(env.STRIPE_WEBHOOK_SECRET);
  if (!secret) return new Response("Stripe webhook secret not configured", { status: 503 });
  const payload = await request.text();
  let event;
  try {
    event = await verifyStripeWebhook({
      payload,
      signatureHeader: request.headers.get("Stripe-Signature"),
      secret,
    });
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }

  const keyMode = stripeModeFromKey(env.STRIPE_SECRET_KEY?.trim() ?? "");
  if ((keyMode === "live") !== event.livemode && keyMode !== "unknown") {
    // Test events reaching a live Worker (or the reverse) are ignored.
    return new Response(JSON.stringify({ ok: true, ignored: "mode_mismatch" }), { status: 200 });
  }

  const handled = new Set([
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "checkout.session.async_payment_failed",
    "checkout.session.expired",
  ]);
  const sessionId = event.data?.object?.object === "checkout.session" ? event.data.object.id : "";
  if (!handled.has(event.type) || !isStripeCheckoutId(sessionId)) {
    return new Response(JSON.stringify({ ok: true, ignored: event.type }), { status: 200 });
  }

  if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    // The payment page closed without payment: the customer's promo code is free to use again.
    await releasePromoForCheckout(env, sessionId);
  }

  const forward = new Request(
    new URL(`/payments/webhook?checkout_id=${encodeURIComponent(sessionId)}`, request.url).toString(),
    { method: "POST" },
  );
  const response = await handlePaymentWebhookRequest(forward, env, null);
  // 30-minute payment window (21 Dec 2026): Stripe has expired the page unpaid, so it can no longer be paid. Its own
  // unpaid holds are let go now rather than 15 minutes later. "expired" is final at Stripe, so a late or repeated
  // event is harmless; only entries still unpaid and attached to this page are released. Never fails the webhook.
  const expiredPage = expiredPageFromStripeEvent(event as never);
  if (expiredPage && expiredPage.checkoutId === sessionId) {
    await releaseExpiredCheckout(env as never, expiredPage).catch(() => 0);
  }
  // 5xx asks Stripe to retry later; anything else is acknowledged.
  return new Response(await response.text(), {
    status: response.status >= 500 ? 500 : 200,
    headers: { "Content-Type": "application/json" },
  });
}

async function recordStripeHoldSafely(
  env: Env,
  checkoutId: string,
  booking: Parameters<typeof recordStripeHoldIfAny>[2],
): Promise<void> {
  if (!isStripeCheckoutId(checkoutId)) return;
  try {
    await recordStripeHoldIfAny(env.TRACKING_STORE, checkoutId, booking);
  } catch (error) {
    console.error("Stripe hold record failed", checkoutId, error instanceof Error ? error.message : "");
  }
}

export async function releaseShortNoticeHoldForReference(
  env: Env,
  reference: string,
  reason: string,
): Promise<boolean> {
  if (!env.TRACKING_STORE || !reference.trim()) return false;
  try {
    let record = await getShortNoticeByReference(env.TRACKING_STORE, reference.trim());
    if (!record) return false;
    const terminal = ["SHORT_NOTICE_DECLINED","SHORT_NOTICE_ALTERNATIVE_DECLINED","SHORT_NOTICE_EXPIRED"].includes(record.status);
    if (record.cardHoldRequired) {
      if (record.cardHoldCleanupAt || (record.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" && record.cardHoldAlternativeCleanupAt)) return true;
      if (record.cardHold?.capturedAt || (!terminal && record.status !== "SHORT_NOTICE_ALTERNATIVE_OFFERED")) return false;
      if (record.cardHoldSetupUncertain && !record.cardHold) {
        const recovered = await recoverStrictHoldSetupPointer(env.TRACKING_STORE, record);
        if (!recovered) return false;
        record = recovered;
      }
      if (record.cardHold && !record.cardHold.releasedAt) {
        if (!await releaseShortNoticeHold(env.TRACKING_STORE, record, reason)) return false;
        const current = await getShortNoticeByReference(env.TRACKING_STORE, reference);
        if (!current) return false;
        record = current;
      }
      if (record.cardHoldSetupUncertain || record.cardHold?.capturedAt ||
        (record.cardHold && !record.cardHold.releasedAt)) return false;
      if (!["SHORT_NOTICE_DECLINED","SHORT_NOTICE_ALTERNATIVE_DECLINED","SHORT_NOTICE_EXPIRED","SHORT_NOTICE_ALTERNATIVE_OFFERED"].includes(record.status)) return false;
      if (!await releaseStrictUnpaidCheckout(env as never, `${reference.trim()}-HOLD`, `short-notice ${reason}`)) return false;
      // Alternative offer retains its agreed discount. A protected/unknown
      // reservation refuses cleanup, so it cannot release the promo either.
      if (terminal && !record.acceptedAlternativeAt && record.booking.promoCode &&
          !await releasePromoForCheckout(env, `sn:${reference.trim()}`)) return false;
      const latest = await getShortNoticeByReference(env.TRACKING_STORE, reference);
      if (!latest || latest.cardHoldSetupUncertain || latest.cardHold?.capturedAt ||
        (latest.cardHold && !latest.cardHold.releasedAt)) return false;
      if (terminal && ["SHORT_NOTICE_DECLINED","SHORT_NOTICE_ALTERNATIVE_DECLINED","SHORT_NOTICE_EXPIRED"].includes(latest.status)) {
        await saveShortNoticeBooking(env.TRACKING_STORE, {...latest,cardHoldCleanupAt:new Date().toISOString()});
        return true;
      }
      if (latest.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED") {
        await saveShortNoticeBooking(env.TRACKING_STORE, {...latest,cardHoldAlternativeCleanupAt:new Date().toISOString()});
        return true;
      }
      return false;
    }
    if (record.cardHold) await releaseShortNoticeHold(env.TRACKING_STORE, record, reason);
    await releaseCheckout(env as never, `${reference.trim()}-HOLD`, `short-notice ${reason}`);
    return true;
  } catch (error) {
    console.error("Short-notice hold release failed", reference, error instanceof Error ? error.message : "");
    return false;
  }
}

/**
 * Owner approved a short-notice request. If the customer's card is held,
 * charge it and confirm the booking now (same confirmation as a paid booking:
 * emails, calendar, tracking). Otherwise the normal payment link stands.
 */
async function captureShortNoticeHoldAndConfirm(
  env: Env,
  approved: { reference: string },
): Promise<Record<string, unknown>> {
  const store = env.TRACKING_STORE;
  if (!store) return {};
  const record = await getShortNoticeByReference(store, approved.reference);
  const hold = record?.cardHold;
  const required = Boolean(record?.cardHoldRequired && !record.acceptedAlternativeAt);
  if (!record || !hold || hold.releasedAt) return required
    ? { cardHold: "capture_failed", cardHoldError: "Original card hold unavailable" } : {};
  if (!hold.capturedAt && !hold.authorisedAt) {
    // Customer never finished the hold page; close it and use the payment link.
    await releaseShortNoticeHold(store, record, "not_authorised_before_approval");
    return { cardHold: "not_authorised" };
  }
  if (record.status !== "SHORT_NOTICE_APPROVED" && record.status !== "SHORT_NOTICE_PAID") {
    return {};
  }

  try {
    if (required) {
      const state = await getCheckoutHoldState(hold.checkoutId);
      if (!requiredShortNoticeHoldMatches(record, state, "authorised") &&
          !requiredShortNoticeHoldMatches(record, state, "captured")) {
        return { cardHold: "capture_failed", cardHoldError: "Original full GBP card hold could not be verified" };
      }
      if (state.paymentIntentStatus === "requires_capture" &&
          (!record.paymentExpiresAt || !Number.isFinite(Date.parse(record.paymentExpiresAt)) ||
            Date.parse(record.paymentExpiresAt) <= Date.now())) {
        const closed = await releaseShortNoticeHold(store, record, "approved_capture_deadline");
        return { cardHold: "capture_failed", cardHoldError: closed ? "Card authorisation released at deadline" : "Card authorisation could not be verified before deadline" };
      }
      if (record.personalQuoteCode && state.paymentIntentStatus !== "succeeded") {
        const quote = await getPersonalQuoteByCode(store, record.personalQuoteCode);
        if (!quote || (quote.singleUse && quote.usedAt && quote.associatedCheckoutId !== hold.checkoutId)) {
          return { cardHold: "capture_failed", cardHoldError: "This personal quote is no longer available for payment" };
        }
      }
    }
    const capture = await captureCheckoutHold(hold.checkoutId, required ? {
      amountGbp: record.amount,
      matches: (state) => requiredShortNoticeHoldMatches(record, state,
        state.paymentIntentStatus === "succeeded" ? "captured" : "authorised") &&
        (state.paymentIntentStatus === "succeeded" || Date.parse(record.paymentExpiresAt ?? "") > Date.now()),
    } : undefined);
    if (!capture.ok) {
      const latest = (await getShortNoticeByReference(store, record.reference)) ?? record;
      await saveShortNoticeBooking(store, {
        ...latest,
        cardHold: { ...hold, lastError: capture.error },
        updatedAt: new Date().toISOString(),
      });
      return { cardHold: "capture_failed", cardHoldError: capture.error };
    }

    if (required && !requiredShortNoticeHoldMatches(record, await getCheckoutHoldState(hold.checkoutId), "captured")) {
      return { cardHold: "capture_failed", cardHoldError: "Full card capture not confirmed; payment needs review" };
    }

    // Bind the hold session as this booking's checkout so the payment gate
    // and finalisation treat it exactly like a normal paid checkout.
    const now = new Date().toISOString();
    const latest = (await getShortNoticeByReference(store, record.reference)) ?? record;
    await saveShortNoticeBooking(store, {
      ...latest,
      checkoutId: hold.checkoutId,
      checkoutReference: hold.checkoutReference,
      checkoutStartedAt: hold.createdAt,
      sumUpCheckoutCreatedAt: hold.createdAt,
      cardHold: { ...hold, capturedAt: hold.capturedAt ?? now, lastError: undefined },
      updatedAt: now,
    });

    const booking = await resolveBookingForCheckout(env, hold.checkoutId, null);
    if (!booking) {
      return { cardHold: "captured", bookingConfirmed: false, cardHoldError: "Booking details missing" };
    }
    const result = await finalizePaidCheckout({
      env,
      checkoutId: hold.checkoutId,
      booking,
      logPaidBookingCalendar,
    });
    return {
      cardHold: "captured",
      bookingConfirmed: result.ok,
      ...(result.paymentReference ? { paymentReference: result.paymentReference } : {}),
      ...(result.ok ? {} : { cardHoldError: result.error || "Confirmation failed" }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Card hold could not be charged";
    console.error("Short-notice hold capture failed", record.reference, message);
    return { cardHold: "capture_failed", cardHoldError: message };
  }
}

export async function runShortNoticeRecoveryAlarm(rawEnv: unknown, reference: string): Promise<void> {
  const env = rawEnv as Env;
  configureShortNoticeDecisionCoordinator(env.SHORT_NOTICE_DECISION_COORDINATOR);
  await runShortNoticeDeadline(env, reference);
  if (!env.TRACKING_STORE) return;
  const record = await getShortNoticeByReference(env.TRACKING_STORE, reference);
  if (!record?.cardHoldRequired) return;
  // These request-specific alarms cover an interrupted capture or cleanup
  // even if a concurrent write lost the global dashboard index entry.
  if (record.status === "SHORT_NOTICE_APPROVED" && !record.acceptedAlternativeAt && record.cardHold) {
    const outcome = await captureShortNoticeHoldAndConfirm(env, record);
    await appendApprovalAudit(env, reference, "capture_alarm", outcome);
    if (outcome.cardHold === "capture_failed") {
      const state = await getCheckoutHoldState(record.cardHold.checkoutId);
      if (state.paymentIntentStatus === "canceled" && checkoutHoldConfirmedUnpaid(state)) {
        await declineShortNoticeAndRelease(env, internalOwnerRequest(env), { reference, reason: "card_hold_unavailable" });
      }
    }
    const latest = await getShortNoticeByReference(env.TRACKING_STORE, reference);
    if (latest?.status === "SHORT_NOTICE_APPROVED") {
      if (!await scheduleShortNoticeDeadline(reference, new Date(Date.now()+5*60_000).toISOString())) throw new Error("Strict hold retry alarm unavailable");
    }
  } else if (record.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" ||
      ["SHORT_NOTICE_DECLINED","SHORT_NOTICE_ALTERNATIVE_DECLINED","SHORT_NOTICE_EXPIRED"].includes(record.status)) {
    await releaseShortNoticeHoldForReference(env, reference, "terminal_cleanup");
    const latest = await getShortNoticeByReference(env.TRACKING_STORE, reference);
    if (latest && ((latest.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" && !latest.cardHoldAlternativeCleanupAt) ||
        (["SHORT_NOTICE_DECLINED","SHORT_NOTICE_ALTERNATIVE_DECLINED","SHORT_NOTICE_EXPIRED"].includes(latest.status) && !latest.cardHoldCleanupAt))) {
      // No id ever returned by provider: retain original finite slot/promo
      // TTLs and stop per-reference polling after the 31-minute page lifetime
      // plus a small grace. Archived cron still recovers a later-known pointer.
      if (latest.cardHoldSetupUncertain && !latest.cardHold &&
          Date.now() - Date.parse(latest.cardHoldSetupStartedAt ?? "") > 36 * 60_000) {
        console.warn("Strict card setup needs provider review; original protection retained");
        return;
      }
      if (!await scheduleShortNoticeDeadline(reference, new Date(Date.now()+5*60_000).toISOString())) throw new Error("Strict hold cleanup alarm unavailable");
    }
  } else if (record.status === "SHORT_NOTICE_AWAITING_APPROVAL" && record.shortNoticeExpiresAt) {
    if (!await scheduleShortNoticeDeadline(reference, record.shortNoticeExpiresAt)) throw new Error("Strict response deadline alarm unavailable");
  }
}
setShortNoticeDeadlineRunner(runShortNoticeRecoveryAlarm);

/**
 * Owner approval → charge the held card → confirm. Shared by the dashboard
 * button and the one-tap link. Capture failures never confirm the booking:
 * - card hold gone (released/expired) → declined, hold released, customer told;
 * - temporary Stripe error → stays approved-but-unpaid, owner alerted, retried
 *   by the 5-minute cron and given up (declined) if it can't be charged.
 */
async function approveShortNoticeAndCapture(
  env: Env,
  request: Request,
  body: Record<string, unknown>,
  siteOrigin: string,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const snEnv = { ...env, TRACKING_STORE: env.TRACKING_STORE! };
  const result = await handleOwnerApproveShortNotice(request, snEnv, body, siteOrigin);
  if ("error" in result) return { status: result.status, payload: { error: result.error } };
  const holdOutcome = await captureShortNoticeHoldAndConfirm(env, result.record);
  if (holdOutcome.cardHold === "capture_failed") {
    await handleShortNoticeCaptureFailure(env, result.record.reference, String(holdOutcome.cardHoldError ?? ""));
  }
  await appendApprovalAudit(env, result.record.reference, "approve", holdOutcome);
  return { status: 200, payload: { ...result, ...holdOutcome } };
}

async function declineShortNoticeAndRelease(
  env: Env,
  request: Request,
  body: Record<string, unknown>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const snEnv = { ...env, TRACKING_STORE: env.TRACKING_STORE! };
  const result = await handleOwnerDeclineShortNotice(request, snEnv, body);
  if ("error" in result) return { status: result.status, payload: { error: result.error } };
  await releaseShortNoticeHoldForReference(env, String(body.reference ?? ""), "declined");
  await appendApprovalAudit(env, String(body.reference ?? ""), "decline", {});
  return { status: 200, payload: { ...result } };
}

/** Append-only approval audit (KV list per reference, 90 days). Never throws. */
async function appendApprovalAudit(
  env: Env,
  reference: string,
  action: string,
  detail: Record<string, unknown>,
): Promise<void> {
  if (!env.TRACKING_STORE || !reference) return;
  try {
    const key = `approval-audit:${reference}`;
    const existing = (await env.TRACKING_STORE.get<unknown[]>(key, "json")) ?? [];
    const entry = {
      at: new Date().toISOString(),
      action,
      ...(typeof detail.cardHold === "string" ? { cardHold: detail.cardHold } : {}),
      ...(typeof detail.bookingConfirmed === "boolean" ? { bookingConfirmed: detail.bookingConfirmed } : {}),
      ...(typeof detail.cardHoldError === "string" ? { error: detail.cardHoldError.slice(0, 200) } : {}),
    };
    await env.TRACKING_STORE.put(key, JSON.stringify([...existing, entry]), {
      expirationTtl: 90 * 24 * 3600,
    });
    console.log("Approval audit", JSON.stringify({ reference, ...entry }));
  } catch (error) {
    console.error("Approval audit write failed", reference, error instanceof Error ? error.message : "");
  }
}

function internalOwnerRequest(env: Env): Request {
  const key = (env.OWNER_ACCESS_KEY || env.DRIVER_ACCESS_KEY || "").trim();
  return new Request("https://internal.invalid/owner", { headers: { "X-Owner-Key": key } });
}

async function handleShortNoticeCaptureFailure(env: Env, reference: string, error: string): Promise<void> {
  const store = env.TRACKING_STORE;
  if (!store) return;
  const record = await getShortNoticeByReference(store, reference);
  const hold = record?.cardHold;
  if (!record || !hold || hold.capturedAt) return;
  let unrecoverable = false;
  try {
    const state = await getCheckoutHoldState(hold.checkoutId);
    // Only a released/expired authorisation is final. "succeeded" means the money
    // was taken and confirmation must be retried, never declined.
    unrecoverable = state.paymentIntentStatus === "canceled";
  } catch {
    unrecoverable = false;
  }
  await notifyOwnerPush(env, {
    category: "payments",
    title: "Card could not be charged",
    body: `${record.booking.customerName || "Customer"} — ${record.reference}. ${
      unrecoverable ? "The hold was no longer available; the request has been declined." : "Retrying automatically."
    }`.slice(0, 160),
    url: "/owner/?ui=mobile#home",
  }).catch(() => undefined);
  if (unrecoverable) {
    console.error("Short-notice capture failed — hold gone, declining", reference, error.slice(0, 200));
    await declineShortNoticeAndRelease(env, internalOwnerRequest(env), {
      reference,
      reason: "card_hold_unavailable",
    });
  }
}

/** Cron: retry approved-but-uncharged holds; decline if still failing 30 min after approval. */
async function retryApprovedShortNoticeCaptures(env: Env, now: Date): Promise<void> {
  const store = env.TRACKING_STORE;
  if (!store) return;
  const open = await listOpenShortNoticeBookings(store);
  for (const record of open) {
    const hold = record.cardHold;
    const required = record.cardHoldRequired && !record.acceptedAlternativeAt;
    if (record.status !== "SHORT_NOTICE_APPROVED" || !hold?.authorisedAt ||
        (!required && (hold.capturedAt || hold.releasedAt))) {
      continue;
    }
    try {
      const outcome = await captureShortNoticeHoldAndConfirm(env, record);
      await appendApprovalAudit(env, record.reference, "capture_retry", outcome);
      if (outcome.cardHold === "capture_failed") {
        const approvedMs = new Date(record.approvedAt ?? record.updatedAt).getTime();
        if (record.cardHoldRequired && !record.acceptedAlternativeAt) {
          const state = await getCheckoutHoldState(hold.checkoutId);
          if (state.paymentIntentStatus === "canceled") {
            await declineShortNoticeAndRelease(env, internalOwnerRequest(env), {
              reference: record.reference, reason: "card_hold_unavailable",
            });
          }
        } else if (now.getTime() - approvedMs > 30 * 60 * 1000) {
          await declineShortNoticeAndRelease(env, internalOwnerRequest(env), {
            reference: record.reference,
            reason: "card_capture_failed",
          });
        }
      }
    } catch (error) {
      console.error("Approved capture retry failed", record.reference, error instanceof Error ? error.message : "");
    }
  }
}

/**
 * One-tap owner links (WhatsApp / push / email): POST { token } to preview,
 * POST { token, action } to decide. The token is verified (HMAC, booking,
 * expiry); the decision then uses the same lock as the dashboard.
 */
async function handleOwnerApprovalLink(
  request: Request,
  env: Env,
  origin: string | null,
  mode: "preview" | "decide",
): Promise<Response> {
  if (!env.TRACKING_STORE) return json({ error: "Storage is not configured" }, 503, origin);
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }
  const verified = await verifyOwnerApprovalToken(env, String(body.token ?? ""));
  if (!verified.ok) return json({ error: verified.error }, 403, origin);
  const record = await getShortNoticeByReference(env.TRACKING_STORE, verified.reference);
  if (!record) return json({ error: "Booking request not found." }, 404, origin);
  if (mode === "preview") {
    const b = record.booking;
    return json(
      {
        ok: true,
        reference: record.reference,
        status: record.status,
        customerName: b.customerName,
        tripDate: b.tripDate,
        tripTime: b.tripTime,
        pickupLabel: b.pickupLabel,
        dropoffLabel: b.dropoffLabel,
        flightNumber: b.flightNumber || "",
        passengers: b.passengers,
        amountLabel: record.amountLabel,
        expiresAt: verified.expiresAt,
        cardHeld: Boolean(record.cardHold?.authorisedAt && !record.cardHold.releasedAt && !record.cardHold.capturedAt),
      },
      200,
      origin,
    );
  }
  const action = String(body.action ?? "");
  const internal = internalOwnerRequest(env);
  if (action === "approve") {
    const out = await approveShortNoticeAndCapture(
      env,
      internal,
      { reference: record.reference },
      BUSINESS_WEBSITE,
    );
    return json(out.payload, out.status, origin);
  }
  if (action === "decline") {
    const out = await declineShortNoticeAndRelease(env, internal, { reference: record.reference });
    return json(out.payload, out.status, origin);
  }
  return json({ error: "Unknown action" }, 400, origin);
}

/** Cron: capture due card holds; email the owner the first time one fails. */
async function runStripeHoldCaptures(env: Env, now: Date): Promise<void> {
  try {
    const result = await processDueStripeHolds(env.TRACKING_STORE, now);
    if (result.captured.length || result.failed.length || result.closed.length) {
      console.log(
        "Stripe hold cron",
        JSON.stringify({
          captured: result.captured.length,
          closed: result.closed.length,
          failed: result.failed.length,
        }),
      );
    }
    const firstFailures = result.failed.filter((f) => f.attempts === 1);
    if (firstFailures.length) {
      const lines = firstFailures.map(
        (f) =>
          `- ${f.customerName || "Customer"} — £${(f.amountGbp ?? 0).toFixed(2)} — ref ${f.checkoutReference || f.checkoutId}\n  Stripe payment ${f.paymentIntentId}: ${f.error}`,
      );
      await trySendOwnerOperationalEmail(env, {
        to: ownerInbox(env),
        subject: "Card hold could not be charged — please check Stripe",
        body:
          `The website tried to charge the following card hold(s) 24 hours before pickup and Stripe refused:\n\n` +
          `${lines.join("\n")}\n\n` +
          `It will keep retrying every 5 minutes. Please check the payment in your Stripe Dashboard ` +
          `(Payments) and capture it there if needed before the hold expires.`,
      });
    }
  } catch (error) {
    console.error("Stripe hold cron failed", error instanceof Error ? error.message : error);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    configureStagingRouteFixture(env as never);
    configureStripe(env);
    configureShortNoticeDecisionCoordinator(env.SHORT_NOTICE_DECISION_COORDINATOR);
    // Owner's morning start time (dashboard) for every short-notice / overnight rule.
    await applyOwnerMorningStart(env.TRACKING_STORE);
    const origin = request.headers.get("Origin");
    try {
    const url = new URL(request.url);
    const route = routePath(url.pathname);
    // A preview copy of the site may look at the live system but never change it.
    if (previewWriteReachedLive(request)) {
      return json({ ok: false, error: PREVIEW_WRITE_BLOCKED_MESSAGE, code: PREVIEW_WRITE_BLOCKED_CODE }, 403, origin);
    }

    if (url.pathname === "/staging/sandbox-status" && request.method === "GET") {
      return new Response(
        JSON.stringify({ sandbox: STAGING_SANDBOX, recentBlocked: STAGING_SANDBOX ? recentBlockedOutbound() : [] }),
        { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders(origin) } },
      );
    }
    // Staging-only test bookings (never present in the live build).
    if (STAGING_SANDBOX) {
      const stagingTest = await handleStagingTestBooking(request, env, ownerAuthorized(request, env), corsHeaders(origin));
      if (stagingTest) return stagingTest;
    }
    // Stage 2 driver jobs — answers 404 unless a DRIVER_DB binding exists (staging only).
    const driverJobsDeps = buildDriverJobsDeps(env, { ownerAuthorized: (req) => ownerAuthorized(req, env), corsHeaders });
    const driverJobsResponse = await handleDriverPortalStage2Request(request, env, driverJobsDeps);
    if (driverJobsResponse) return driverJobsResponse;
    // Record Unsuccessful Pickup (owner dashboard + driver portal).
    if (isUnsuccessfulPickupPath(url.pathname)) {
      const incident = await handleUnsuccessfulPickupRequest(
        request,
        env,
        buildUnsuccessfulPickupDeps(env, { ownerAuthorized: (req) => ownerAuthorized(req, env), corsHeaders }, driverJobsDeps),
      );
      if (incident) return incident;
    }
    // Stage 1 driver accounts — answers 404 unless a DRIVER_DB binding exists (staging only).
    const driverAccountsResponse = await handleDriverAccountsRequest(request, env, {
      ownerAuthorized: (req) => ownerAuthorized(req, env),
      corsHeaders,
      onUrgentReport: (report) => raiseUrgentReportEscalation(env, driverJobsDeps, report),
      // Read-only booking lookup for the suspension review alert.
      findUpcomingBookingsForDriver: async (driver) => {
        if (!env.TRACKING_STORE) return [];
        return upcomingBookingsForDriver(await listAllBookingJobs(env.TRACKING_STORE), driver, londonTodayYmd());
      },
      // Read-only: current state of one booking, to verify the owner's update.
      checkBookingAssignment: async (reference, driver) => {
        if (!env.TRACKING_STORE) return { found: false, cancelled: false, assignedToThisDriver: false, otherDriver: "" };
        let job = await getBookingJob(env.TRACKING_STORE, reference);
        if (!job) {
          job = (await listAllBookingJobs(env.TRACKING_STORE)).find((j) => (j.paymentReference || "").trim() === reference) ?? null;
        }
        return checkBookingAssignment(job, driver);
      },
    });
    if (driverAccountsResponse) return driverAccountsResponse;

    // Email promo codes (public request / validate / config + Owner Dashboard section).
    if (isPromoPath(url.pathname)) {
      return handlePromoRequest(request, env, origin);
    }

    // Google review sequence: tracked review links (public, token only) and the owner's Google reviews screen.
    if (isReviewSequencePath(url.pathname)) {
      const reviewSequenceResponse = await handleReviewSequenceRequest(request, env, origin, { emailDeps: emailCentreDeps(env) });
      if (reviewSequenceResponse) return reviewSequenceResponse;
    }

    // Christmas video viewing figures (anonymous counters + Owner Dashboard → Marketing).
    if (isChristmasVideoPath(url.pathname)) {
      return handleChristmasVideoRequest(request, env, origin);
    }

    // Stripe webhook (server-to-server, signature-verified inside).
    if (
      (url.pathname === "/payments/stripe-webhook" || url.pathname === "/api/payments/stripe-webhook") &&
      request.method === "POST"
    ) {
      return handleStripeWebhookRequest(request, env);
    }
    if (url.pathname === "/payments/provider-status" && request.method === "GET") {
      return new Response(JSON.stringify(paymentProviderStatus(env), null, 2), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/payments/stripe-session" || url.pathname === "/api/payments/stripe-session") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      return handleStripeSessionRequest(request, env, origin);
    }

    // Server-to-server from Meta — no CORS, signature-verified inside.
    // Resend "email.received" webhook for the owner inbox (server-to-server, signature checked).
    if (url.pathname === "/inbound/resend" && request.method === "POST") {
      // Stage 7: the inbox handler is unchanged; the automatic acknowledgement (off unless
      // "inbound_ack" is live) runs after it has verified and stored the email.
      const ackCopy = request.clone() as unknown as Request;
      const stored = await handleResendInboundWebhook(request, env);
      return afterInboundWebhook(env, emailCentreDeps(env), ackCopy, stored, ctx);
    }
    // Deposit bookings: customer pay link for the card balance + SumUp return.
    if (url.pathname === "/card-balance/pay" && request.method === "GET") {
      return handleCardBalancePay(request, env);
    }
    if (url.pathname === "/card-balance/return" && request.method === "GET") {
      return handleCardBalanceReturn(request, env);
    }
    // Google Ads scheduled conversion upload (server-to-server, HTTP Basic auth).
    if (url.pathname === "/ads/paid-bookings.csv" && (request.method === "GET" || request.method === "HEAD")) {
      return handleAdsOfflineFeed(request, env);
    }
    if (url.pathname.replace(/^\/api(?=\/owner\/)/, "") === "/owner/ads-feed" && request.method === "GET") {
      return handleOwnerAdsFeed(request, env, request.headers.get("Origin"), false);
    }
    if (url.pathname.replace(/^\/api(?=\/owner\/)/, "") === "/owner/ads-feed/rotate" && request.method === "POST") {
      return handleOwnerAdsFeed(request, env, request.headers.get("Origin"), true);
    }
    // Phone assistant (fonio) — all /voice/* routes share VOICE_WEBHOOK_SECRET auth when set.
    const voicePath = url.pathname.replace(/^\/api(?=\/voice\/)/, "");
    if (voicePath.startsWith("/voice/")) {
      const denied = voiceAuthDenied(request, env);
      if (denied) return denied;
    }
    // Inbound Webhook: load minimal caller context before the conversation (≤5s).
    if ((voicePath === "/voice/inbound") && (request.method === "POST" || request.method === "GET")) {
      return handleVoiceInbound(request, env);
    }
    // Google Places address lookup for incomplete / conversational places (hotels, landmarks, airports).
    if (voicePath === "/voice/address-search" && request.method === "POST") {
      return handleVoiceAddressSearch(request, env);
    }
    // Live quote — same pricing engine as the website and WhatsApp.
    if (voicePath === "/voice/quote" && request.method === "POST") {
      return handleVoiceQuote(request, env);
    }
    if (voicePath === "/voice/send-link" && request.method === "POST") {
      return handleVoiceSendLink(request, env);
    }
    // Caller's addresses unclear: send them the WhatsApp quote form (Flow) to tap their own.
    if (voicePath === "/voice/quote-form" && request.method === "POST") {
      return handleVoiceQuoteForm(request, env);
    }
    // Caller agreed: send our website quote link by WhatsApp or email — no price needed first.
    if (voicePath === "/voice/website-link" && request.method === "POST") {
      return handleVoiceWebsiteLink(request, env);
    }
    // Unpaid provisional hold from a phone-priced quote (never marks paid).
    if (voicePath === "/voice/provisional-booking" && request.method === "POST") {
      return handleVoiceProvisionalBooking(request, env);
    }
    // Callback / urgent / unclear enquiry message for the team (never creates a paid booking).
    if (voicePath === "/voice/message" && request.method === "POST") {
      return handleVoiceMessage(request, env);
    }
    // After the conversation: call summary log + optional WhatsApp follow-up (with consent).
    if (voicePath === "/voice/call-ended" && request.method === "POST") {
      return handleVoiceCallEnded(request, env);
    }
    if (voicePath === "/voice/booking" && request.method === "POST") {
      return handleVoiceBooking(request, env);
    }
    if (voicePath === "/voice/booking-link" && request.method === "POST") {
      return handleVoiceBookingLink(request, env);
    }
    if (url.pathname === "/ads/spend-report" && request.method === "POST") {
      return handleAdsSpendReport(request, env);
    }
    if (url.pathname.replace(/^\/api(?=\/owner\/)/, "") === "/owner/ads-spend" && request.method === "GET") {
      return handleOwnerAdsSpend(request, env, request.headers.get("Origin"));
    }
    if (url.pathname.replace(/^\/api(?=\/owner\/)/, "") === "/owner/voice-calls" && request.method === "GET") {
      return handleOwnerVoiceCalls(request, env, request.headers.get("Origin"));
    }
    // The in-WhatsApp quote form: WhatsApp's encrypted data endpoint, and its key setup.
    if (isQuoteFormPath(url.pathname)) {
      return handleQuoteFormRequest(request, env);
    }
    if (isQuoteFormSetupPath(url.pathname) && request.method === "GET") {
      return handleQuoteFormSetup(request, env);
    }
    if (isWhatsAppWebhookPath(url.pathname)) {
      return handleWhatsAppWebhook(request, env, ctx);
    }
    if (isWhatsAppConnectPath(url.pathname)) {
      return handleWhatsAppConnect(request, env);
    }
    if (isWhatsAppTemplatesPath(url.pathname) && request.method === "GET") {
      return handleWhatsAppTemplates(request, env);
    }
    if (isWhatsAppStatusPath(url.pathname)) {
      return handleWhatsAppStatus(env);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin),
      });
    }

    // Private recommended fares (Smart Quote Stage 2): 404 unless OWNER_FARE_RECOMMENDATIONS = "1".
    if (isFareRecommendationPath(url.pathname)) {
      return handleFareRecommendationRoute(request, env, corsHeaders(origin));
    }
    if (isBespokeQuotePath(url.pathname)) {
      return handleBespokeQuoteRoute(request, env, origin, { logPaidBookingCalendar });
    }
    // Email Centre foundations: inert (404) unless EMAIL_CENTRE_ENABLED = "1".
    if (url.pathname === "/email/resend-events" && request.method === "POST") {
      return handleResendEmailEvents(request, env, emailCentreDeps(env));
    }
    if (url.pathname.startsWith("/owner/email-centre")) {
      const handled = await handleEmailCentreOwnerRoute(request, env, origin, emailCentreDeps(env));
      if (handled) return handled;
    }
    // Social Media Centre: inert (404) unless SOCIAL_CENTRE_ENABLED = "1".
    if (isSocialCentrePath(url.pathname)) {
      return handleSocialCentreRoute(request, env, origin);
    }
    if (isBespokeDeliveryWebhookPath(url.pathname)) {
      return handleBespokeDeliveryWebhook(request, env);
    }
    if (isBelfastEventsPath(url.pathname)) {
      return handleBelfastEventsRoute(request, env, origin);
    }
    if (isEventToursPath(url.pathname)) {
      return handleEventToursRoute(request, env, origin);
    }
    if (isEventsAutomationPath(url.pathname)) {
      return handleEventsAutomationRoute(request, env, origin);
    }

    if (/^\/(api\/)?owner\/private-gps-test$/.test(url.pathname)) {
      return handlePrivateGpsTest(request, env, origin);
    }

    if (/^\/(api\/)?paid-bookings\/send-meet-greet$/.test(url.pathname)) {
      return handleOwnerSendMeetGreetEmail(request, env, origin);
    }

    if (/^\/(api\/)?meet-greet\/(status|checkout|confirm)$/.test(url.pathname)) {
      return handleMeetGreetUpgrade(request, env, origin);
    }

    if (
      url.pathname === "/tip/status" ||
      url.pathname === "/api/tip/status" ||
      url.pathname === "/tip/checkout" ||
      url.pathname === "/api/tip/checkout" ||
      url.pathname === "/tip/confirm" ||
      url.pathname === "/api/tip/confirm"
    ) {
      return handlePublicTipRequest(request, env, origin);
    }

    if (
      url.pathname === "/tap/tip/status" ||
      url.pathname === "/api/tap/tip/status" ||
      url.pathname === "/tap/tip/checkout" ||
      url.pathname === "/api/tap/tip/checkout" ||
      url.pathname === "/tap/event" ||
      url.pathname === "/api/tap/event" ||
      url.pathname === "/tap/wifi" ||
      url.pathname === "/api/tap/wifi" ||
      url.pathname === "/owner/tap-wifi" ||
      url.pathname === "/api/owner/tap-wifi" ||
      url.pathname === "/owner/tap-wifi/template" ||
      url.pathname === "/api/owner/tap-wifi/template" ||
      url.pathname === "/owner/tap-metrics" ||
      url.pathname === "/api/owner/tap-metrics"
    ) {
      return handleTapPublicRequest(request, env, origin);
    }
    // WhatsApp Message Centre → "Save our details" (owner key only): settings, history, test, resend.
    if (
      url.pathname === "/owner/whatsapp-centre/save-details" ||
      url.pathname === "/api/owner/whatsapp-centre/save-details" ||
      url.pathname === "/owner/whatsapp-centre/save-details/test" ||
      url.pathname === "/api/owner/whatsapp-centre/save-details/test" ||
      url.pathname === "/owner/whatsapp-centre/save-details/resend" ||
      url.pathname === "/api/owner/whatsapp-centre/save-details/resend"
    ) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerSaveOurDetails(request, env as never, url.pathname);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    // WhatsApp Message Centre: switches, emergency stop, history, costs, owner test, manual retry (owner key only).
    if (isWhatsAppCentrePath(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerWhatsAppCentre(request, env as never, url.pathname);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    // Promo Codes → 10% saved-quote offer (owner key only). Saving never sends anything.
    if (isOwnerPromotionalOfferPath(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerPromotionalOffer(request, env);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    // Promo Codes → Belfast ⇄ Dublin offer (owner key only). Saving never sends anything.
    if (isOwnerBelfastDublinOfferPath(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerBelfastDublinOffer(request, env as never);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    // Add a stop (#1462): the owner's switch (owner key only), and a price for a journey with stops.
    if (isOwnerJourneyStopsPath(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerJourneyStops(request, env);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    if (isJourneyStopsQuotePath(url.pathname)) return handleJourneyStopsQuote(request, origin, env);
    // WhatsApp Message Centre → 10% price offer switches (owner key only). Saving never sends anything.
    if (url.pathname === "/owner/whatsapp-centre/price-offer" || url.pathname === "/api/owner/whatsapp-centre/price-offer") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerPriceOffer(request, env as never);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    // WhatsApp Message Centre → fare explanation switches (owner key only). Saving never sends anything.
    if (url.pathname === "/owner/whatsapp-centre/fare-explanation" || url.pathname === "/api/owner/whatsapp-centre/fare-explanation") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerFareExplanation(request, env as never);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    // WhatsApp Message Centre → personalised picture cards switch and preview (owner key only).
    if (
      url.pathname === "/owner/whatsapp-centre/picture-cards" ||
      url.pathname === "/api/owner/whatsapp-centre/picture-cards" ||
      url.pathname === "/owner/whatsapp-centre/picture-cards/preview" ||
      url.pathname === "/api/owner/whatsapp-centre/picture-cards/preview"
    ) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      const res = await handleOwnerPictureCards(request, env as never, url.pathname);
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders(origin))) headers.set(k, v as string);
      return new Response(res.body, { status: res.status, headers });
    }
    // Guest Wi-Fi controlled test email (owner key only): to the business mailbox only, marked Test.
    if (url.pathname === "/owner/tap-wifi/test-email" || url.pathname === "/api/owner/tap-wifi/test-email") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (!ownerAuthorized(request, env)) return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders(origin) });
      if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers: corsHeaders(origin) });
      const result = await sendGuestWifiTestEmail(env, emailCentreDeps(env));
      return Response.json(result, { status: result.ok ? 200 : 502, headers: { ...corsHeaders(origin), "Cache-Control": "no-store" } });
    }

    if (
      (url.pathname === "/quote/calculate" || url.pathname === "/api/quote/calculate") &&
      (request.method === "POST" || request.method === "OPTIONS")
    ) {
      return handleQuoteCalculateRequest(request, origin, env, ctx);
    }

    // Smart Journey (Stage 2c): an optional fare after the normal quote. Answers "no offer" whenever
    // offers are off (always, in production, until approved); never changes the normal quote.
    // The website reports a pilot offer it actually displayed (signed offer token only; for the pilot report).
    if (url.pathname === "/quote/smart-journey/shown" || url.pathname === "/api/quote/smart-journey/shown") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
      const shownBody = (await request.json().catch(() => null)) as { token?: unknown } | null;
      const allowed = await allowBookingFunnelRequest(request, env).catch(() => true);
      if (allowed && shownBody) await markSmartJourneyOfferShown(env as never, shownBody.token).catch(() => undefined);
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === "/quote/smart-journey" || url.pathname === "/api/quote/smart-journey") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
      const sjBody = (await request.json().catch(() => null)) as { quoteReceipt?: unknown; returnOfferToken?: unknown } | null;
      const found = sjBody && (await allowBookingFunnelRequest(request, env).catch(() => true))
        ? await Promise.race([
            // A return-offer link means no Smart Journey fare (no discount stacking).
            findSmartJourneyOffer(env as never, sjBody.quoteReceipt, {}, {
              returnOfferToken: sjBody.returnOfferToken,
              origin,
              availabilityPreview: customerSmartAvailabilityPreviewRequested(request),
              ownerTest: ownerAuthorized(request, env),
            }),
            new Promise<{ offer: null; reason: string }>((resolve) => setTimeout(() => resolve({ offer: null, reason: "timeout" }), 8000)),
          ])
        : { offer: null, reason: "invalid" };
      // Customers never see why there was no offer; the owner key (testing) does.
      const sjOut = ownerAuthorized(request, env) ? { offer: found.offer, reason: found.reason, timing: (found as { timing?: unknown }).timing ?? null } : { offer: found.offer };
      return new Response(JSON.stringify(sjOut), {
        status: 200,
        headers: { ...corsHeaders(origin), "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    if (
      (url.pathname === "/quote/availability" || url.pathname === "/api/quote/availability") &&
      (request.method === "POST" || request.method === "OPTIONS")
    ) {
      return handleQuoteAvailabilityRequest(request, origin, env);
    }

    if (
      (url.pathname === "/owner/quick-quotes" || url.pathname === "/api/owner/quick-quotes") &&
      (request.method === "POST" || request.method === "OPTIONS")
    ) {
      return handleOwnerCreateQuickQuote(request, env, origin);
    }

    if (
      (url.pathname === "/quick-quotes/reschedule" || url.pathname === "/api/quick-quotes/reschedule") &&
      (request.method === "POST" || request.method === "OPTIONS")
    ) {
      return handlePublicQuickQuoteReschedule(request, env, origin);
    }

    if (
      (url.pathname === "/quick-quotes/by-id" || url.pathname === "/api/quick-quotes/by-id") &&
      (request.method === "GET" || request.method === "OPTIONS")
    ) {
      return handlePublicQuickQuoteLookup(request, env, origin);
    }

    if (url.pathname === "/saved-quotes/settings" && request.method === "GET") {
      if (!env.TRACKING_STORE) return json({ error: "Storage unavailable" }, 503, origin);
      const settings = await getBookingSettings(env.TRACKING_STORE);
      return new Response(JSON.stringify(settings.saveQuote), { headers: { ...corsHeaders(origin), "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }

    if (isSavedQuotesCreatePath(url.pathname) && request.method === "POST") {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      return handleCreateSavedQuote(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        origin,
      );
    }

    if (isReturnOfferLookupPath(url.pathname) && request.method === "GET") {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      return handleGetReturnOffer(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        origin,
      );
    }

    if (isSavedQuotesLookupPath(url.pathname) && request.method === "GET") {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      return handleGetSavedQuote(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        origin,
      );
    }

    if (
      (url.pathname === "/saved-quotes/requote" || url.pathname === "/api/saved-quotes/requote") &&
      request.method === "POST"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      if (!await allowSavedQuoteRequest(env.TRACKING_STORE, request, undefined, true)) return json({ error: "Too many requests" }, 429, origin);
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ error: "Invalid JSON body." }, 400, origin);
      }
      const token = normalizeSavedQuoteToken(String(body.token ?? body.t ?? ""));
      const record = await getSavedQuoteByToken(env.TRACKING_STORE, token);
      if (!record) {
        return json({ error: "Quote not found." }, 404, origin);
      }
      const latest = await markSavedQuoteExpiredIfNeeded(env.TRACKING_STORE, record);
      const access = evaluateSavedQuoteAccess(latest);
      if (!access.ok) {
        return json(
          {
            error: access.error,
            quote: toSavedQuotePublicSummary(latest),
            canBook: false,
          },
          access.error === "expired" || access.error === "booked" ? 409 : 404,
          origin,
        );
      }
      const tripDate = String(body.tripDate ?? latest.journey.tripDate).trim();
      const tripTime = String(body.tripTime ?? latest.journey.tripTime).trim();
      const returnDate =
        body.returnDate !== undefined
          ? String(body.returnDate || "").trim() || undefined
          : latest.journey.returnDate;
      const returnTime =
        body.returnTime !== undefined
          ? String(body.returnTime || "").trim() || undefined
          : latest.journey.returnTime;
      const scheduleChanged = savedQuoteScheduleChanged(latest.journey, { tripDate, tripTime });
      const priced = await buildAuthoritativeSavedQuotePricing({
        journey: {
          ...latest.journey,
          tripDate,
          tripTime,
          returnDate,
          returnTime,
        },
        clientSubmittedAmount: Number(body.clientAmount) || undefined,
        googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
        pricing: savedQuotePricingFor(await loadOwnerPricingOrDefault(env), latest),
        env,
        airportToAirport: true,
      });
      if (!priced.ok) {
        return json({ error: priced.message, reason: priced.reason }, 422, origin);
      }
      return json(
        {
          ok: true,
          scheduleChanged,
          amount: priced.pricing.totalAmount,
          amountLabel: priced.pricing.amountLabel,
          lockedOriginalAmount: latest.pricing.totalAmount,
          originalAmountLabel: latest.pricing.amountLabel,
          originalQuoteUntouched: true,
          tripDate,
          tripTime,
          returnDate,
          returnTime,
          quote: toSavedQuotePublicSummary(latest),
        },
        200,
        origin,
      );
    }

    if (isPaidBookingAmendLookupPath(url.pathname) && request.method === "POST") {
      return handleCustomerAmendLookup(request, env, origin);
    }

    if (isPaidBookingAmendSchedulePath(url.pathname) && request.method === "POST") {
      return handleCustomerAmendSchedule(request, env, origin);
    }
    if (isPaidBookingAmendPayPath(url.pathname) && request.method === "POST") {
      return handleCustomerAmendPay(request, env, origin);
    }
    if (isPaidBookingAmendReturnPath(url.pathname) && request.method === "POST") {
      return handleCustomerAmendReturn(request, env, origin);
    }
    if (isPaidBookingAmendAbandonPath(url.pathname) && request.method === "POST") {
      return handleCustomerAmendAbandon(request, env, origin);
    }

    if (
      (url.pathname === "/contact.vcf" || url.pathname === "/api/contact.vcf") &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      return handleContactVCardRequest(request, origin);
    }

    const trackSubRoute = parseTrackSubRoute(url.pathname);
    if (trackSubRoute === "sharing" && request.method === "POST") {
      return handleCustomerSharingRequest(request, env, origin);
    }

    if (trackSubRoute === "location" && request.method === "POST") {
      return handleCustomerLocationRequest(request, env, origin);
    }

    if (isTestDriverDetailEmailsPath(url.pathname) && request.method === "POST") {
      return handleTestDriverDetailEmails(request, env, origin);
    }

    const trackToken = parseTrackTokenFromPath(url.pathname);
    if (trackToken && request.method === "GET") {
      return handlePublicTrackRequest(trackToken, env, origin);
    }

    const driverRoute = parseDriverRoute(url.pathname);
    if (driverRoute === "portal-exchange" && request.method === "POST") {
      return handleDriverPortalExchangeRequest(request, env, origin);
    }

    if (driverRoute === "portal-sign-out" && request.method === "POST") {
      return handleDriverPortalSignOutRequest(request, env, origin);
    }

    if (driverRoute === "portal-remember-key" && request.method === "POST") {
      return handleDriverPortalRememberKeyRequest(request, env, origin);
    }

    if (driverRoute === "portal-revoke-profile" && request.method === "POST") {
      return handleOwnerRevokeDriverAppSessionsRequest(request, env, origin);
    }

    if (driverRoute === "jobs" && request.method === "GET") {
      return handleDriverJobsRequest(request, env, origin);
    }

    if (driverRoute === "status" && request.method === "GET") {
      return handleDriverStatusRequest(request, env, origin);
    }

    if (driverRoute === "bookings-update" && request.method === "POST") {
      return handleDriverUpdateBookingRequest(request, env, origin);
    }

    if (driverRoute === "assign" && request.method === "POST") {
      return handleDriverAssignRequest(request, env, origin);
    }

    if (driverRoute === "deassign" && request.method === "POST") {
      return handleDriverDeassignRequest(request, env, origin);
    }

    if (driverRoute === "assignment-response" && request.method === "POST") {
      return handleDriverAssignmentResponseRequest(request, env, origin);
    }

    if (driverRoute === "roster" && request.method === "GET") {
      return handleDriverRosterRequest(request, env, origin);
    }

    if (driverRoute === "vehicle-profiles" && request.method === "GET") {
      return handleDriverVehicleProfilesRequest(request, env, origin);
    }

    if (driverRoute === "vehicle" && request.method === "GET") {
      return handleDriverVehicleGetRequest(request, env, origin);
    }

    if (driverRoute === "vehicle" && request.method === "POST") {
      return handleDriverVehicleSaveRequest(request, env, origin);
    }

    if (driverRoute === "sharing" && request.method === "POST") {
      return handleDriverSharingRequest(request, env, origin);
    }

    if (driverRoute === "location" && request.method === "POST") {
      return handleDriverLocationRequest(request, env, origin);
    }

    if (driverRoute === "location-history" && request.method === "GET") {
      return handleDriverLocationHistoryRequest(request, env, origin);
    }

    if (isJourneyTransitionPath(url.pathname) && request.method === "POST") {
      return handleJourneyTransitionRequest(request, env, origin);
    }

    if (isJourneySessionPath(url.pathname) && request.method === "POST") {
      return handleJourneySessionRequest(request, env, origin);
    }

    if (isJourneyEvidencePath(url.pathname) && request.method === "GET") {
      return handleJourneyEvidenceRequest(request, env, origin);
    }

    if (url.pathname === "/paid-bookings/ads-diagnostic") {
      return handlePaidBookingAdsDiagnostic(request, env, origin);
    }

    if (isJourneyDiagnosticPath(url.pathname) && request.method === "GET") {
      return handleTrackingDiagnosticRequest(request, env, origin);
    }

    if (isEnsureTrackingPath(url.pathname) && request.method === "POST") {
      return handleEnsureTrackingRequest(request, env, origin);
    }

    if (isOwnerProfilePath(url.pathname) && request.method === "GET") {
      return handleOwnerProfileGetRequest(request, env, origin);
    }

    if (isOwnerProfilePath(url.pathname) && request.method === "POST") {
      return handleOwnerProfileSaveRequest(request, env, origin);
    }

    if (isPublicBookingNoticePath(url.pathname)) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(origin) });
      }
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      const result = await handlePublicGetBookingNotice({
        TRACKING_STORE: env.TRACKING_STORE,
      });
      return json(result, 200, origin);
    }

    if (isStartingFaresPath(url.pathname)) return handleStartingFares(request, env, origin);

    if (isPublicPricingConfigPath(url.pathname)) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(origin) });
      }
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handlePublicGetPricingConfig(env, origin);
    }

    if (isOwnerPricingPath(url.pathname)) {
      return handleOwnerPricingRequest(request, env, origin);
    }

    if (isOwnerProfitabilityTestPath(url.pathname)) {
      return handleOwnerProfitabilityTestRequest(request, env, origin);
    }

    if (isOwnerBookingSettingsPath(url.pathname)) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      if (request.method === "GET") {
        const result = await handleOwnerGetBookingSettings(request, {
          ...env,
          TRACKING_STORE: env.TRACKING_STORE,
        });
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (request.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerSaveBookingSettings(
          request,
          { ...env, TRACKING_STORE: env.TRACKING_STORE },
          body,
        );
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      return json({ error: "Method not allowed" }, 405, origin);
    }

    // Belfast–Dublin Smart Journey pilot (owner only): settings, emergency stop, reporting.
    {
      const pilotPath = ({ "/owner/smart-journey/pilot": "settings", "/owner/smart-journey/pilot/stop": "stop", "/owner/smart-journey/pilot/report": "report" } as const)[url.pathname as "/owner/smart-journey/pilot"];
      if (pilotPath) {
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
        const { handleOwnerCorridorPilot } = await import("./smart-journey-pilot");
        const { offersLive } = await import("./smart-journey-offers");
        const result = await handleOwnerCorridorPilot(request, env as never, pilotPath, { offersLive: () => offersLive(env as never) });
        return json(result.body, result.status, origin);
      }
    }

    // Smart Journey Stage 1b: owner-only planning records (separate "smart-journey:" storage).
    if (isOwnerSmartJourneyPath(url.pathname)) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const result = await handleOwnerSmartJourney(request, { ...env, TRACKING_STORE: env.TRACKING_STORE });
      return json(result.body, result.status, origin);
    }

    // Owner-approved journey-time corrections: stores the measured road time on named bookings only (dry run by default).
    if (DURATION_APPLY_PATHS.has(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      const result = await handleJourneyDurationApply(request, env as never);
      return json(result.body, result.status, origin);
    }

    // Owner-approved resize of an existing reservation to the time its booking needs (dry run by default; the booking
    // record is never written).
    if (DURATION_RESIZE_PATHS.has(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      const result = await handleJourneyDurationResize(request, env as never);
      return json(result.body, result.status, origin);
    }

    // Journey-time preview (owner only, read-only): which reservations use an estimated journey time.
    if (DURATION_PREVIEW_PATHS.has(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      const result = await handleJourneyDurationPreview(request, env as never);
      return json(result.body, result.status, origin);
    }

    // Smart Journey daily self-check: public heartbeat (times and status only) and the owner's last report.
    if (url.pathname.includes("smart-journey-monitor") || url.pathname.includes("smart-journey/self-check")) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      const result = await handleSelfCheckRoutes(request, env as never, url.pathname);
      if (result) return json(result.body, result.status, origin);
    }

    // Smart Journey Stage 2a: owner-only, read-only view of the booking reservations ledger.
    // Smart Journey Stage 2c: reservation activation (owner) and the Smart Journey offers switch.
    if (ACTIVATION_PATHS.has(url.pathname) || OFFERS_SWITCH_PATHS.has(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      const result = ACTIVATION_PATHS.has(url.pathname)
        ? await handleReservationsActivation(request, env as never)
        : await handleOffersSwitch(request, env as never);
      return json(result.body, result.status, origin);
    }

    // Cancelled bookings that still hold time: owner-only, a dry run unless told otherwise (20 Dec 2026).
    if (REPAIR_CANCELLED_PATHS.has(url.pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
      const result = await handleRepairCancelled(request, env as never);
      return json(result.body, result.status, origin);
    }

    if (isOwnerReservationsPath(url.pathname)) {
      const result = await handleOwnerReservations(request, env);
      return json(result.body, result.status, origin);
    }

    if (isOwnerEmptyRunPath(url.pathname)) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const result = await handleOwnerEmptyRun(request, { ...env, TRACKING_STORE: env.TRACKING_STORE });
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    if (isOwnerSmartOpsPath(url.pathname)) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const smartEnv = { ...env, TRACKING_STORE: env.TRACKING_STORE };
      if (
        (url.pathname === "/owner/smart-ops" || url.pathname === "/api/owner/smart-ops") &&
        request.method === "GET"
      ) {
        const result = await handleOwnerGetSmartOps(request, smartEnv);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname === "/owner/smart-ops" || url.pathname === "/api/owner/smart-ops") &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerSaveSmartOps(request, smartEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname === "/owner/smart-ops/evaluate" ||
          url.pathname === "/api/owner/smart-ops/evaluate") &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerEvaluateSmartOps(request, smartEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname === "/owner/smart-ops/calendar" ||
          url.pathname === "/api/owner/smart-ops/calendar") &&
        request.method === "GET"
      ) {
        const result = await handleOwnerSmartOpsCalendar(request, smartEnv);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname === "/owner/smart-ops/empty-legs" ||
          url.pathname === "/api/owner/smart-ops/empty-legs") &&
        request.method === "GET"
      ) {
        const result = await handleOwnerEmptyLegsPreview(request, smartEnv);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      return json({ error: "Method not allowed" }, 405, origin);
    }

    // Address-to-Address personalised quote requests
    if (
      (url.pathname === "/a2a-quotes" ||
        url.pathname === "/api/a2a-quotes" ||
        url.pathname.endsWith("/a2a-quotes")) &&
      request.method === "POST"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400, origin);
      }
      const result = await handleCreateA2aQuoteRequest(
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        body,
      );
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    // Owner Dashboard phone notifications (subscribe, preferences, test).
    {
      const pushResponse = await handleOwnerPushRequest(request, env, origin);
      if (pushResponse) return pushResponse;
    }

    // Owner inbox: emails copied in from bookings@ via Resend receiving, replies, email-a-customer.
    {
      const inboxRoutes: Record<string, { method: string; run: () => Promise<Response> }> = {
        "/owner/inbox": { method: "GET", run: () => handleOwnerInboxList(request, env, origin) },
        "/owner/inbox/thread": { method: "GET", run: () => handleOwnerInboxThread(request, env, origin) },
        "/owner/inbox/reply": { method: "POST", run: () => handleOwnerInboxReply(request, env, origin) },
        "/owner/inbox/archive": { method: "POST", run: () => handleOwnerInboxArchive(request, env, origin) },
        "/owner/inbox/setup": { method: "POST", run: () => handleOwnerInboxSetup(request, env, origin) },
        "/owner/email-customer/draft": { method: "GET", run: () => handleOwnerEmailCustomerDraft(request, env, origin) },
        "/owner/email-customer": { method: "POST", run: () => handleOwnerEmailCustomer(request, env, origin) },
      };
      const inboxRoute = inboxRoutes[url.pathname.replace(/^\/api(?=\/owner\/)/, "")];
      if (inboxRoute && request.method === inboxRoute.method) {
        return inboxRoute.run();
      }
    }

    if (
      (url.pathname === "/google-reviews/summary" || url.pathname === "/api/google-reviews/summary") &&
      request.method === "GET"
    ) {
      return handleGoogleReviewSummary(env, origin);
    }

    // Customer "My bookings" (passwordless email-code sign-in).
    if (
      (url.pathname === "/customer/login/request" || url.pathname === "/api/customer/login/request") &&
      request.method === "POST"
    ) {
      return handleCustomerLoginRequest(request, env, origin);
    }
    if (
      (url.pathname === "/customer/login/verify" || url.pathname === "/api/customer/login/verify") &&
      request.method === "POST"
    ) {
      return handleCustomerLoginVerify(request, env, origin);
    }
    if (
      (url.pathname === "/customer/bookings" || url.pathname === "/api/customer/bookings") &&
      request.method === "GET"
    ) {
      return handleCustomerBookings(request, env, origin);
    }
    if (
      (url.pathname === "/customer/logout" || url.pathname === "/api/customer/logout") &&
      request.method === "POST"
    ) {
      return handleCustomerLogout(request, env, origin);
    }

    // Owner dashboard: WhatsApp assistant transcripts (list, or one chat with ?phone=).
    if (
      (url.pathname === "/owner/marketing/subscribers" || url.pathname === "/api/owner/marketing/subscribers") &&
      request.method === "GET"
    ) {
      return handleOwnerMarketingSubscribers(request, env, origin);
    }

    if (
      (url.pathname === "/owner/marketing/send" || url.pathname === "/api/owner/marketing/send") &&
      request.method === "POST"
    ) {
      return handleOwnerMarketingSend(request, env, origin);
    }

    if (
      (url.pathname === "/owner/whatsapp-chats" || url.pathname === "/api/owner/whatsapp-chats") &&
      request.method === "GET"
    ) {
      if (!ownerAuthorized(request, env)) {
        return json({ error: "Unauthorized — owner access required." }, 401, origin);
      }
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const phone = url.searchParams.get("phone")?.trim();
      if (phone) {
        const chat = await getWhatsAppChat(env.TRACKING_STORE, phone);
        if (!chat) return json({ error: "Chat not found" }, 404, origin);
        const assistantPaused = await isWhatsAppAssistantPaused(env.TRACKING_STORE, phone);
        return json({ ok: true, chat, assistantPaused }, 200, origin);
      }
      return json({ ok: true, chats: await listWhatsAppChats(env.TRACKING_STORE) }, 200, origin);
    }

    // Owner dashboard: reply from the assistant's number, or hand the chat back to the assistant.
    if (
      (url.pathname === "/owner/whatsapp-chats/reply" || url.pathname === "/api/owner/whatsapp-chats/reply") &&
      request.method === "POST"
    ) {
      if (!ownerAuthorized(request, env)) {
        return json({ error: "Unauthorized — owner access required." }, 401, origin);
      }
      const body = (await request.json().catch(() => ({}))) as {
        phone?: unknown;
        text?: unknown;
        action?: unknown;
        sendId?: unknown;
      };
      const phone = String(body.phone ?? "");
      if (body.action === "resume") {
        await resumeWhatsAppAssistant(env, phone);
        return json({ ok: true, assistantPaused: false }, 200, origin);
      }
      const result = await ownerReplyToWhatsAppChat(env, phone, String(body.text ?? ""), new Date(), String(body.sendId ?? ""));
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    if (
      (url.pathname === "/owner/a2a-quotes" || url.pathname === "/api/owner/a2a-quotes") &&
      request.method === "GET"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const result = await handleOwnerListA2aQuotes(request, {
        ...env,
        TRACKING_STORE: env.TRACKING_STORE,
      });
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    if (
      (url.pathname === "/booking-jobs/send-quote" ||
        url.pathname === "/api/booking-jobs/send-quote" ||
        url.pathname.endsWith("/booking-jobs/send-quote")) &&
      request.method === "POST"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400, origin);
      }
      const result = await handleBookingJobSendQuote(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        body,
      );
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    if (
      (url.pathname === "/owner/a2a-quotes/approve" ||
        url.pathname === "/api/owner/a2a-quotes/approve" ||
        url.pathname.endsWith("/a2a-quotes/approve")) &&
      request.method === "POST"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400, origin);
      }
      const result = await handleOwnerApproveA2aQuote(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        body,
      );
      if ("error" in result) return json({ error: result.error, ...("code" in result && result.code ? { code: result.code } : {}) }, result.status, origin);
      return json(result, 200, origin);
    }

    if (
      (url.pathname === "/owner/a2a-quotes/update-journey" ||
        url.pathname === "/api/owner/a2a-quotes/update-journey" ||
        url.pathname.endsWith("/a2a-quotes/update-journey")) &&
      request.method === "POST"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400, origin);
      }
      const result = await handleOwnerUpdateA2aQuoteJourney(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        body,
      );
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    if (
      (url.pathname === "/owner/a2a-quotes/resend-payment-email" ||
        url.pathname === "/api/owner/a2a-quotes/resend-payment-email" ||
        url.pathname.endsWith("/a2a-quotes/resend-payment-email")) &&
      request.method === "POST"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400, origin);
      }
      const result = await handleOwnerResendA2aPaymentEmail(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        body,
      );
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    if (
      (url.pathname === "/a2a-quotes/by-token" ||
        url.pathname === "/api/a2a-quotes/by-token" ||
        url.pathname.endsWith("/a2a-quotes/by-token")) &&
      request.method === "GET"
    ) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const token = (url.searchParams.get("token") ?? "").trim();
      if (!token) return json({ error: "Missing payment token" }, 400, origin);
      const result = await handlePublicA2aQuote(
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        token,
      );
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(result, 200, origin);
    }

    if (
      request.method === "POST" &&
      (url.pathname === "/owner/request-link/preview" ||
        url.pathname === "/api/owner/request-link/preview" ||
        url.pathname === "/owner/request-link/send-quote" ||
        url.pathname === "/api/owner/request-link/send-quote")
    ) {
      // "Send a price" link from the owner's New request email (signed, one booking only).
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400, origin);
      }
      const loaded = await loadJobForOwnerRequestToken(env, String(body.token ?? ""));
      if (!loaded.ok) return json({ error: loaded.error }, loaded.status, origin);
      if (url.pathname.endsWith("/preview")) {
        return json(ownerRequestPreview(loaded.job), 200, origin);
      }
      const result = await handleBookingJobSendQuote(
        internalOwnerRequest(env),
        { ...env, TRACKING_STORE: env.TRACKING_STORE! },
        { id: loaded.job.id, quotedPrice: body.quotedPrice, validityMinutes: body.validityMinutes },
      );
      if ("error" in result) return json({ error: result.error }, result.status, origin);
      return json(
        {
          ok: true,
          job: ownerRequestPreview(result.job),
          payUrl: result.payUrl,
          paymentEmailSent: result.paymentEmailSent,
          ...(result.paymentEmailError ? { paymentEmailError: result.paymentEmailError } : {}),
        },
        200,
        origin,
      );
    }

    if (
      request.method === "POST" &&
      (url.pathname === "/owner/approval-link/preview" ||
        url.pathname === "/api/owner/approval-link/preview" ||
        url.pathname === "/owner/approval-link/decide" ||
        url.pathname === "/api/owner/approval-link/decide")
    ) {
      return handleOwnerApprovalLink(
        request,
        env,
        origin,
        url.pathname.endsWith("/decide") ? "decide" : "preview",
      );
    }

    if (isOwnerShortNoticePath(url.pathname)) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const snEnv = { ...env, TRACKING_STORE: env.TRACKING_STORE };
      if (
        (url.pathname === "/owner/short-notice" || url.pathname === "/api/owner/short-notice") &&
        request.method === "GET"
      ) {
        const result = await handleOwnerListShortNotice(request, snEnv);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname === "/owner/short-notice/archived" ||
          url.pathname === "/api/owner/short-notice/archived" ||
          url.pathname.endsWith("/short-notice/archived")) &&
        request.method === "GET"
      ) {
        const result = await handleOwnerListArchivedShortNotice(request, snEnv);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname.endsWith("/remove-from-dashboard") ||
          url.pathname.includes("/remove-from-dashboard")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerRemoveFromDashboard(request, snEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname.endsWith("/restore-to-dashboard") ||
          url.pathname.includes("/restore-to-dashboard")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerRestoreToDashboard(request, snEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname.endsWith("/approve") || url.pathname.includes("/approve")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const out = await approveShortNoticeAndCapture(
          env,
          request,
          body,
          resolveShortNoticeSiteOrigin(request, body, BUSINESS_WEBSITE),
        );
        return json(out.payload, out.status, origin);
      }
      if (
        (url.pathname.endsWith("/decline") || url.pathname.includes("/decline")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const out = await declineShortNoticeAndRelease(env, request, body);
        return json(out.payload, out.status, origin);
      }
      if (
        (url.pathname.endsWith("/resend-payment-email") ||
          url.pathname.includes("/resend-payment-email")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerResendPaymentEmail(
          request,
          snEnv,
          body,
          resolveShortNoticeSiteOrigin(request, body, BUSINESS_WEBSITE),
        );
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname.endsWith("/offer-alternative") ||
          url.pathname.includes("/offer-alternative")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerOfferAlternativeTime(
          request,
          snEnv,
          body,
          resolveShortNoticeSiteOrigin(request, body, BUSINESS_WEBSITE),
        );
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        // A new time means a new payment link; release the original hold.
        await releaseShortNoticeHoldForReference(env, String(body.reference ?? ""), "alternative_offered");
        return json(result, 200, origin);
      }
      if (
        (url.pathname.endsWith("/resend-alternative-email") ||
          url.pathname.includes("/resend-alternative-email")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerResendAlternativeEmail(
          request,
          snEnv,
          body,
          resolveShortNoticeSiteOrigin(request, body, BUSINESS_WEBSITE),
        );
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname.endsWith("/withdraw-alternative") ||
          url.pathname.includes("/withdraw-alternative")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerWithdrawAlternativeOffer(request, snEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      return json({ error: "Method not allowed" }, 405, origin);
    }

    if (isOwnerPersonalQuotesPath(url.pathname)) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const pqEnv = { ...env, TRACKING_STORE: env.TRACKING_STORE };
      if (
        (url.pathname === "/owner/personal-quotes" ||
          url.pathname === "/api/owner/personal-quotes") &&
        request.method === "GET"
      ) {
        const result = await handleOwnerListPersonalQuotes(request, pqEnv);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname === "/owner/personal-quotes" ||
          url.pathname === "/api/owner/personal-quotes") &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerCreatePersonalQuote(request, pqEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      if (
        (url.pathname.endsWith("/deactivate") || url.pathname.includes("/deactivate")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handleOwnerDeactivatePersonalQuote(request, pqEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }
      return json({ error: "Method not allowed" }, 405, origin);
    }

    if (isPublicPersonalQuoteValidatePath(url.pathname) && request.method === "POST") {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400, origin);
      }
      const result = await handlePublicValidatePersonalQuote(
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        body,
      );
      if (!result.ok) {
        return json({ error: result.error }, result.status, origin);
      }
      return json(result, 200, origin);
    }

    if (isPublicPersonalQuoteTokenPath(url.pathname) && request.method === "GET") {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const token = (url.searchParams.get("t") ?? url.searchParams.get("token") ?? "").trim();
      const result = await handlePublicPersonalQuoteByToken(
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        token,
      );
      if (!result.ok) {
        return json({ error: result.error }, result.status, origin);
      }
      return json(result, 200, origin);
    }

    if (isPublicShortNoticePath(url.pathname)) {
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      const snEnv = { ...env, TRACKING_STORE: env.TRACKING_STORE };

      if (
        (url.pathname.endsWith("/alternative-offer") ||
          url.pathname.includes("/alternative-offer")) &&
        request.method === "GET"
      ) {
        const token = (url.searchParams.get("token") ?? "").trim();
        if (!token) return json({ error: "Missing acceptance token" }, 400, origin);
        const record = await getShortNoticeByAcceptToken(env.TRACKING_STORE, token);
        if (!record) {
          return json(
            {
              error:
                "This acceptance link is no longer valid. The offer may have been withdrawn or replaced — contact us on WhatsApp if you still need a pickup.",
            },
            410,
            origin,
          );
        }
        return json({ ok: true, offer: publicAlternativeOfferSummary(record) }, 200, origin);
      }

      if (
        (url.pathname.endsWith("/accept-alternative") ||
          url.pathname.includes("/accept-alternative")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handlePublicAcceptAlternativeTime(
          request,
          snEnv,
          body,
          resolveShortNoticeSiteOrigin(request, body, BUSINESS_WEBSITE),
        );
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }

      if (
        (url.pathname.endsWith("/decline-alternative") ||
          url.pathname.includes("/decline-alternative")) &&
        request.method === "POST"
      ) {
        let body: Record<string, unknown>;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400, origin);
        }
        const result = await handlePublicDeclineAlternativeTime(request, snEnv, body);
        if ("error" in result) return json({ error: result.error }, result.status, origin);
        return json(result, 200, origin);
      }

      if (request.method === "GET") {
        const token = (url.searchParams.get("token") ?? "").trim();
        if (!token) return json({ error: "Missing payment token" }, 400, origin);
        const record = await getShortNoticeByToken(env.TRACKING_STORE, token);
        if (!record) return json({ error: "Payment link not found." }, 404, origin);
        // Public summary — never expose the raw token again; payment still uses URL token.
        return json({ ok: true, booking: publicShortNoticeSummary(record) }, 200, origin);
      }

      return json({ error: "Method not allowed" }, 405, origin);
    }

    if (!route) {
      return json({ error: "Not found" }, 404, origin);
    }

    if (route === "bookings") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleBookingRequest(request, env, origin);
    }

    if (route === "bookings-refund") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      if (new URL(request.url).pathname === PAID_ANOTHER_WAY_PATH) return handlePaidAnotherWayRequest(request, env, origin);
      if (new URL(request.url).pathname.endsWith(REFUND_STATUS_PATH)) return handleRefundStatusRequest(request, env, origin);
      return handleRefundRequest(request, env, origin);
    }

    if (route === "ad-fraud-ingest") {
      return handleAdFraudIngestRequest(request, env, origin);
    }
    if (route === "ad-fraud-admin") {
      return handleAdFraudAdminSummaryRequest(request, env, origin);
    }
    if (route === "ad-fraud-admin-visitor") {
      return handleAdFraudAdminVisitorRequest(request, env, origin);
    }

    if (route === "paid-bookings-refund-diagnostics") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleRefundDiagnosticsRequest(request, env, origin);
    }

    if (route === "paid-bookings-refund-test-checkout") {
      return handleRefundTestCheckoutRequest(request, env, origin);
    }
    if (route === "paid-bookings-refund-test-list") {
      return handleRefundTestListRequest(request, env, origin);
    }
    if (route === "paid-bookings-refund-test-refund") {
      return handleRefundTestRefundRequest(request, env, origin);
    }
    if (route === "paid-bookings-refund-test-ensure-tracking") {
      return handleRefundTestEnsureTrackingRequest(request, env, origin);
    }
    if (route === "paid-bookings-amendment-test-seed") {
      return handleAmendmentTestSeedRequest(request, env, origin);
    }
    if (route === "paid-bookings-amendment-test-list") {
      return handleAmendmentTestListRequest(request, env, origin);
    }

    if (route === "paid-bookings-financial-summary") {
      return handlePaidBookingsFinancialSummaryRequest(request, env, origin);
    }

    if (route === "owner-driver-payments") {
      return handleOwnerDriverPaymentsSummaryRequest(request, env, origin);
    }

    if (route === "owner-driver-payments-record") {
      return handleRecordDriverPaidRequest(request, env, origin);
    }

    if (route === "owner-driver-payments-correct") {
      return handleCorrectDriverPaidRequest(request, env, origin);
    }

    if (route === "paid-bookings-cash-collected") {
      return handlePaidBookingCashCollectedRequest(request, env, origin);
    }

    if (route === "paid-bookings") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handlePaidBookingsListRequest(request, env, origin);
    }

    if (route === "paid-bookings-pending") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handlePendingCheckoutsListRequest(request, env, origin);
    }

    if (route === "paid-bookings-finalize") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleFinalizeCheckoutRequest(request, env, origin, logPaidBookingCalendar);
    }

    if (route === "paid-bookings-reconcile-transactions") {
      return handleReconcileSumUpTransactionsRequest(request, env, origin);
    }

    if (route === "paid-bookings-resend") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handlePaidBookingResendRequest(request, env, origin);
    }

    if (route === "paid-bookings-return-offer-send") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      if (!env.TRACKING_STORE) {
        return json({ error: "Storage is not configured" }, 503, origin);
      }
      return handleManualReturnOfferSend(
        request,
        { ...env, TRACKING_STORE: env.TRACKING_STORE },
        origin,
      );
    }

    if (route === "paid-bookings-edit") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handlePaidBookingEditRequest(request, env, origin);
    }

    if (route === "paid-bookings-updated-confirmation") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handlePaidBookingSendUpdatedConfirmationRequest(request, env, origin);
    }

    if (route === "paid-bookings-review-request") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleReviewRequestSendRequest(request, env, origin);
    }

    if (route === "paid-bookings-reopen-job") {
      return handleReopenJobRequest(request, env, origin);
    }

    if (route === "booking-jobs") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleBookingJobsListRequest(request, env, origin);
    }

    if (route === "booking-jobs-mark-paid") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleBookingJobMarkPaidRequest(request, env, origin);
    }

    if (route === "booking-jobs-assign-driver") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleBookingJobAssignDriverRequest(request, env, origin);
    }

    if (route === "driver-accept") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleDriverAcceptLookupRequest(request, env, origin);
    }

    if (route === "driver-accept-confirm") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }
      return handleDriverAcceptConfirmRequest(request, env, origin);
    }

    if (route === "quote-leads") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleQuoteLeadRequest(request, env, origin);
    }

    if (route === "quote-stats") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleQuoteStatsRequest(request, env, origin);
    }

    if (route === "payments") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      const started = performance.now();
      const timing: Record<string, number> = {};
      const timedResponse = (response: Response) => {
        const headers = new Headers(response.headers);
        headers.set("Server-Timing", Object.entries({ ...timing, total: performance.now() - started })
          .map(([name, duration]) => `${name};dur=${duration.toFixed(1)}`).join(", "));
        return new Response(response.body, { status: response.status, headers });
      };
      const body = await request.clone().json().catch(() => null) as Record<string, unknown> | null;
      const booking = body?.booking as Record<string, unknown> | undefined;
      const snToken = String(body?.shortNoticeToken ?? "").trim();
      if ((!booking && !snToken) || !env.QUOTE_LEAD_COORDINATOR) return timedResponse(await handlePaymentRequest(request, env, origin, ctx, timing));
      try {
        // An accepted changed-time payment link resolves its personal quote on the
        // server. It must use the same single-use key as the original booking code,
        // even when the locked payment request contains no client booking.
        const locked = snToken && env.TRACKING_STORE ? await getShortNoticeByToken(env.TRACKING_STORE, snToken) : null;
        if (snToken && !locked) return timedResponse(json({ error: "Payment link not found." }, 404, origin));
        const identityBooking = locked?.booking ?? booking;
        if (!identityBooking) return timedResponse(await handlePaymentRequest(request, env, origin, ctx, timing));
        const identity = [identityBooking.customerEmail, identityBooking.pickupLabel, identityBooking.dropoffLabel,
          identityBooking.tripDate, identityBooking.tripTime, identityBooking.returnJourney, identityBooking.returnDate,
          identityBooking.returnTime, identityBooking.vehicle, identityBooking.passengers, identityBooking.suitcases];
        const digest = await paymentOperationHash({...body, redirectUrl:undefined, supersedesCheckoutId:undefined,
          booking:{...identityBooking,termsAcceptedAt:Boolean(String(identityBooking.termsAcceptedAt ?? "").trim())}});
        const personalCode = normalizePersonalQuoteCode(String(locked?.personalQuoteCode ?? body?.personalQuoteCode ?? ""));
        const personal = personalCode && env.TRACKING_STORE
          ? await getPersonalQuoteByCode(env.TRACKING_STORE, personalCode) : null;
        if (personalCode && !personal) return timedResponse(json({ error: "Personal quote not found." }, 409, origin));
        const operationIdentity = personal?.singleUse ? ["single-use-personal-quote", personalCode] : identity;
        const {result} = await runPaymentOperation({namespace:env.QUOTE_LEAD_COORDINATOR,
          key:`payment-create:${await paymentOperationHash(operationIdentity)}`,digest,
          run:async()=>{const response=await handlePaymentRequest(request,env,origin,ctx,timing); return {status:response.status,body:await response.json() as Record<string,unknown>};},
          // A definite validation rejection made no provider request. Never retry
          // an ambiguous 5xx automatically (the provider may have accepted it).
          retrySafe:result=>result.body.code === "card_hold_not_started" || result.body.code === "route_service_unavailable" || (result.status < 500 && !(result.status === 200 && result.body.checkoutId)),
          // The customer went back to an option they chose earlier: that earlier payment
          // page was closed unpaid when they changed the booking, so make a fresh one.
          closedUnpaid:async result=>{
            const id=String(result.body?.checkoutId ?? "").trim();
            if(!id || !pendingCheckoutStoreConfigured(env.TRACKING_STORE)) return false;
            const earlier=await getPendingCheckout(env.TRACKING_STORE,id);
            if (earlier?.supersededAt && !earlier.finalizedAt) return true;
            if (earlier?.checkoutKind === "short-notice-hold" && earlier.shortNoticeReference && !earlier.finalizedAt) {
              const record = await getShortNoticeByReference(env.TRACKING_STORE, earlier.shortNoticeReference);
              if (!record || (!record.cardHoldRequired && !(personal?.singleUse && normalizePersonalQuoteCode(record.personalQuoteCode ?? "") === personalCode)) ||
                  record.cardHold?.checkoutId !== id || !record.cardHold.releasedAt) return false;
              const terminal = ["SHORT_NOTICE_DECLINED","SHORT_NOTICE_ALTERNATIVE_DECLINED","SHORT_NOTICE_EXPIRED"].includes(record.status);
              const exactAcceptedAlternative = locked?.reference === record.reference &&
                locked.paymentToken === snToken && record.status === "SHORT_NOTICE_APPROVED" && Boolean(record.acceptedAlternativeAt);
              // A released original while its alternative is still open/payable is
              // not permission to reopen the personal code. Only its exact accepted
              // alternative token can replace that closed hold.
              if (!terminal && !exactAcceptedAlternative) return false;
              const state = await getCheckoutHoldState(id);
              return state.checkoutReference === earlier.checkoutReference && checkoutHoldConfirmedUnpaid(state);
            }
            if (personal?.singleUse && earlier && normalizePersonalQuoteCode(earlier.personalQuoteCode ?? "") === personalCode &&
                !earlier.finalizedAt && !earlier.paymentReference) {
              // Re-opening the ordinary personal-quote page is safe only after
              // the exact provider page is known unable to take another payment.
              if (isStripeCheckoutId(id)) {
                const state = await getCheckoutHoldState(id);
                return state.checkoutReference === earlier.checkoutReference && checkoutHoldConfirmedUnpaid(state);
              }
              const state = await getSumUpCheckout(env.SUMUP_API_KEY?.trim() ?? "", id);
              return state.id === id && state.checkout_reference === earlier.checkoutReference && !isSumUpCheckoutPaid(state) &&
                ["EXPIRED","CANCELED","CANCELLED"].includes(state.status ?? "");
            }
            return false;
          },
        });
        return timedResponse(json(result.body,result.status,origin));
      } catch(error) {
        return json({error:error instanceof PaymentOperationBusy ? error.message : "Payment status is uncertain. Please contact us before trying another payment.",code:"payment_in_progress"},409,origin);
      }
    }

    if (route === "payments-webhook") {
      if (request.method !== "POST" && request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handlePaymentWebhookRequest(request, env, origin);
    }

    if (route === "payments-confirm") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handlePaymentConfirmRequest(request, env, origin);
    }

    if (route === "flights") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleFlightLookupRequest(url, env, origin);
    }

    if (route === "calendar-status") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleCalendarStatusRequest(env, origin);
    }

    if (route === "email-status") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleEmailStatusRequest(env, origin);
    }

    if (route === "payment-status") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handlePaymentStatusRequest(env, origin);
    }

    if (route === "marketing-opt-in") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleMarketingOptInRequest(request, env, origin);
    }

    if (route === "marketing-unsubscribe") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405, origin);
      }

      return handleMarketingUnsubscribeRequest(request, env, origin);
    }

    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, origin);
    }

    if (!env.GOOGLE_PLACES_API_KEY && !env.GETADDRESS_API_KEY && !env.IDEAL_POSTCODES_API_KEY) {
      return json({ error: "Address lookup is not configured" }, 503, origin);
    }

    // Browser / Personal Quotes fallback when NEXT_PUBLIC_GOOGLE_PLACES_API_KEY
    // is missing or referrer-blocked — Worker holds the server Places key.
    const forwardGeocodeEarly = url.searchParams.get("forwardGeocode")?.trim() ?? "";
    if (
      forwardGeocodeEarly &&
      (route === "addresses" || route === "geocode") &&
      env.GOOGLE_PLACES_API_KEY
    ) {
      if (forwardGeocodeEarly.length < 8) {
        return json({ error: "Address too short" }, 400, origin);
      }
      try {
        const coords = await geocodeAddress(env.GOOGLE_PLACES_API_KEY, forwardGeocodeEarly);
        if (!coords) {
          return json({ error: "Address not found" }, 404, origin);
        }
        return json(
          {
            lat: coords.lat,
            lng: coords.lng,
            provider: "google",
            address: forwardGeocodeEarly,
          },
          200,
          origin,
        );
      } catch {
        return json({ error: "Geocoding failed" }, 502, origin);
      }
    }

    if (route === "geocode") {
      const lat = url.searchParams.get("lat");
      const lon = url.searchParams.get("lon");
      const airportCode = url.searchParams.get("airport")?.trim().toUpperCase() ?? "";

      if (!lat || !lon) {
        return json({ error: "Missing coordinates" }, 400, origin);
      }

      const latitude = Number(lat);
      const longitude = Number(lon);

      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return json({ error: "Invalid coordinates" }, 400, origin);
      }

      try {
        const address = await reverseGeocodeGoogle(
          env.GOOGLE_PLACES_API_KEY,
          latitude,
          longitude,
          airportCode,
        );

        if (!address) {
          return json({ error: "Location is outside the service area" }, 404, origin);
        }

        return json({ address, provider: "google" }, 200, origin);
      } catch {
        return json({ error: "Geocoding failed" }, 502, origin);
      }
    }

    const id = url.searchParams.get("id")?.trim();
    const query = url.searchParams.get("q")?.trim() ?? "";
    const airportCode = url.searchParams.get("airport")?.trim().toUpperCase() ?? "";
    const sessionToken = url.searchParams.get("session")?.trim() ?? undefined;

    if (id) {
      try {
        const userInput = url.searchParams.get("userInput")?.trim() || undefined;
        const served = servedAirportFromPlaceId(id);
        if (served) {
          return json(
            {
              address: served.formattedAddress,
              formattedAddress: served.formattedAddress,
              displayAddress: served.formattedAddress,
              placeName: served.name,
              placeId: served.placeId,
              lat: served.lat,
              lng: served.lng,
              countryCode: served.countryCode,
              postalCode: served.postalCode,
              streetNumber: null,
              route: null,
              locality: null,
              provider: "served-airport",
            },
            200,
            origin,
          );
        }

        if (isIdealPostcodesPlaceId(id)) {
          const details = await resolveIdealPostcodesDetails(id, airportCode);
          if (!details) {
            return json({ error: "Address not found" }, 404, origin);
          }

          let lat = details.lat;
          let lng = details.lng;
          if ((lat == null || lng == null) && env.GOOGLE_PLACES_API_KEY) {
            const coords = await geocodeAddress(env.GOOGLE_PLACES_API_KEY, details.formattedAddress);
            if (coords) {
              lat = coords.lat;
              lng = coords.lng;
            }
          }

          return json(
            {
              address: details.formattedAddress,
              placeId: details.placeId,
              lat,
              lng,
              countryCode: details.countryCode,
              postalCode: details.postalCode,
              streetNumber: details.streetNumber,
              route: details.route,
              locality: details.locality,
              provider: "ideal-postcodes",
            },
            200,
            origin,
          );
        }

        if (id.startsWith("ga:") && env.GETADDRESS_API_KEY) {
          const details = await resolveGetAddressDetails(
            env.GETADDRESS_API_KEY,
            id,
            airportCode,
          );
          if (!details) {
            return json({ error: "Address not found" }, 404, origin);
          }

          let lat = details.lat;
          let lng = details.lng;
          if ((lat == null || lng == null) && env.GOOGLE_PLACES_API_KEY) {
            const coords = await geocodeAddress(env.GOOGLE_PLACES_API_KEY, details.formattedAddress);
            if (coords) {
              lat = coords.lat;
              lng = coords.lng;
            }
          }

          return json(
            {
              address: details.formattedAddress,
              placeId: details.placeId,
              lat,
              lng,
              countryCode: details.countryCode,
              postalCode: details.postalCode,
              streetNumber: details.streetNumber,
              route: details.route,
              locality: details.locality,
              provider: "getaddress",
            },
            200,
            origin,
          );
        }

        if (!env.GOOGLE_PLACES_API_KEY) {
          return json({ error: "Address lookup is not configured" }, 503, origin);
        }

        const suggestionName = url.searchParams.get("suggestionName")?.trim() || undefined;

        const details = await resolveGooglePlaceDetails(
          env.GOOGLE_PLACES_API_KEY,
          id,
          airportCode,
          sessionToken,
          userInput,
          suggestionName,
        );

        if (!details) {
          return json({ error: "Address not found" }, 404, origin);
        }

        return json(
          {
            address: details.displayAddress,
            formattedAddress: details.formattedAddress,
            displayAddress: details.displayAddress,
            placeName: details.placeName,
            placeId: details.placeId,
            lat: details.lat,
            lng: details.lng,
            countryCode: details.countryCode,
            postalCode: details.postalCode,
            streetNumber: details.streetNumber,
            route: details.route,
            locality: details.locality,
            provider: "google",
          },
          200,
          origin,
        );
      } catch {
        return json({ error: "Address lookup failed" }, 502, origin);
      }
    }

    if (query.length < 3) {
      return json({ suggestions: [] }, 200, origin);
    }

    try {
      const postcode = extractNorthernIrelandPostcode(query);
      const isPureNiPostcode = isPureFullNorthernIrelandPostcodeQuery(query);

      // Optional paid Ideal Postcodes — only when a key is configured.
      if (
        isPureNiPostcode &&
        env.IDEAL_POSTCODES_API_KEY &&
        shouldUseIdealPostcodes(airportCode, query)
      ) {
        const premises = await searchIdealPostcodes(
          env.IDEAL_POSTCODES_API_KEY,
          query,
          airportCode,
        );
        if (premises.length > 0) {
          return json(
            {
              suggestions: premises.slice(0, 100),
              provider: "ideal-postcodes",
              configured: {
                idealPostcodes: true,
                getaddress: Boolean(env.GETADDRESS_API_KEY?.trim()),
                google: Boolean(env.GOOGLE_PLACES_API_KEY?.trim()),
              },
            },
            200,
            origin,
          );
        }
      }

      // Free path: full postcode alone cannot list every property without PAF data.
      // Ask the customer for a house number / building name (handled in AddressInput).
      if (isPureNiPostcode) {
        return json(
          {
            suggestions: [],
            needsHouseNumber: true,
            postcode: postcode ?? undefined,
            provider: "google",
            hint: "Enter your house number or building name to find your exact address.",
            configured: {
              idealPostcodes: Boolean(env.IDEAL_POSTCODES_API_KEY?.trim()),
              getaddress: Boolean(env.GETADDRESS_API_KEY?.trim()),
              google: Boolean(env.GOOGLE_PLACES_API_KEY?.trim()),
            },
          },
          200,
          origin,
        );
      }

      const tasks: Promise<Awaited<ReturnType<typeof searchGoogleAddressSuggestions>>>[] = [];

      if (env.IDEAL_POSTCODES_API_KEY && shouldUseIdealPostcodes(airportCode, query)) {
        tasks.push(searchIdealPostcodes(env.IDEAL_POSTCODES_API_KEY, query, airportCode));
      }

      if (env.GETADDRESS_API_KEY && shouldUseGetAddress(airportCode, query)) {
        tasks.push(searchGetAddress(env.GETADDRESS_API_KEY, query, airportCode));
      }

      if (env.GOOGLE_PLACES_API_KEY) {
        tasks.push(
          searchGoogleAddressSuggestions(
            env.GOOGLE_PLACES_API_KEY,
            query,
            airportCode,
            sessionToken,
          ),
        );
      }

      let unavailable = false;
      const results = await Promise.all(
        tasks.map(async (task, index) => {
          try {
            return await task;
          } catch (error) {
            if (isPlacesQuotaError(error)) {
              unavailable = true;
            }
            console.error(`Address provider task ${index} failed`, error);
            return [];
          }
        }),
      );
      const suggestions = results.flat();

      const merged = rankAddressSuggestions(
        suggestions.filter((item) => isAllowedAutocompleteLabel(item.label, airportCode)),
        query,
        airportCode,
      );

      // First-class served airports (BFS / BHD / DUB) — reliable even when Places is GB-only.
      const served = matchServedAirportSuggestions(query).filter((item) =>
        isAllowedAutocompleteLabel(item.label, airportCode),
      );
      const byId = new Set<string>();
      const finalSuggestions = [];
      for (const item of [...served, ...merged]) {
        const id = (item.id || item.label).toLowerCase();
        if (byId.has(id)) continue;
        byId.add(id);
        finalSuggestions.push(item);
      }

      const providers: string[] = [];
      if (env.IDEAL_POSTCODES_API_KEY?.trim()) providers.push("ideal-postcodes");
      if (env.GETADDRESS_API_KEY?.trim()) providers.push("getaddress");
      if (env.GOOGLE_PLACES_API_KEY?.trim()) providers.push("google");

      const debugRequested = url.searchParams.get("debug") === "1";
      const trace = debugRequested ? takeLastAddressSuggestionTrace() : null;

      return json(
        {
          suggestions: finalSuggestions.slice(0, 10),
          provider: providers.join("+") || "none",
          unavailable: unavailable && finalSuggestions.length === 0,
          configured: {
            idealPostcodes: Boolean(env.IDEAL_POSTCODES_API_KEY?.trim()),
            getaddress: Boolean(env.GETADDRESS_API_KEY?.trim()),
            google: Boolean(env.GOOGLE_PLACES_API_KEY?.trim()),
          },
          ...(trace
            ? {
                debug: {
                  cacheHit: trace.cacheHit,
                  primaryStrong: trace.primaryStrong,
                  fallbackRan: trace.fallbackRan,
                  fallbackKind: trace.fallbackKind,
                  primaryLabels: trace.primaryLabels,
                },
              }
            : {}),
        },
        200,
        origin,
      );
    } catch {
      return json({ error: "Address lookup failed" }, 502, origin);
    }
    } catch (error) {
      if (error instanceof ShortNoticeRevisionUnavailable) return json({ error: error.message, code: "short_notice_unavailable" }, 503, origin);
      if (error instanceof ShortNoticeRevisionConflict) return json({ error: error.message }, 409, origin);
      throw error;
    }
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // Dashboard staging has no crons; refuse to run scheduled jobs there even if one is added.
    if (STAGING_SANDBOX) return;
    configureStripe(env);
    configureShortNoticeDecisionCoordinator(env.SHORT_NOTICE_DECISION_COORDINATOR);
    await applyOwnerMorningStart(env.TRACKING_STORE);
    // Shared reservations (Stage 2c): keep manual journeys protected 60 days ahead. Off in production.
    await scheduledManualJourneySync(env as never, new Date());
    // Reservation recovery (18 Dec 2026): what the ledger missed during an outage (a payment's confirmation, a
    // booking change, a job going back to the owner) is put right within minutes, even if nobody checks out.
    // Inert while reservations are off. Never throws.
    const cron = event.cron;
    // Once per 5 minutes: the hourly :30 trigger fires at the same moment and must not run a second pass.
    if (cron !== SELF_CHECK_CRON) ctx.waitUntil(import("./booking-reservations-wiring").then((m) => m.scheduledReconcile(env as never)).catch(() => undefined));
    // Smart Journey self-check (read-only; hourly, daily summary at 19:30 UK). Off unless SMART_JOURNEY_SELF_CHECK = "1".
    if (cron === SELF_CHECK_CRON) ctx.waitUntil(scheduledSmartJourneySelfCheck(env as never, new Date(event.scheduledTime)));
    // Hourly: a cancelled booking that still holds time is let go (20 Dec 2026); the self-check reports anything left.
    // Inert while reservations are off. Never throws.
    if (cron === SELF_CHECK_CRON) ctx.waitUntil(import("./booking-protection-paths").then((m) => m.repairCancelledBookingTime(env as never)).catch(() => undefined));
    // Social Media Centre: hourly check that the read-only Facebook connection still works, with an owner alert if not.
    // Reads only. Inert unless SOCIAL_CENTRE_ENABLED = "1" and SOCIAL_FACEBOOK_READ = "1". Never throws.
    if (cron === SOCIAL_WATCH_CRON) ctx.waitUntil(runSocialConnectionWatch(env as never, new Date(event.scheduledTime)));
    // Driver portal housekeeping (expired offers, repeat alerts). Inert without a DRIVER_DB binding.
    if (env.DRIVER_DB) {
      ctx.waitUntil(
        runDriverJobsMaintenance(env, buildDriverJobsDeps(env, { ownerAuthorized: () => false, corsHeaders })).catch((error) =>
          console.error("driver jobs maintenance failed", error instanceof Error ? error.message : error),
        ),
      );
    }
    // Promo codes: mark expired codes and apply the retention periods (hourly job; cheap
    // indexed deletes). Inert until migration 0005 exists.
    if (env.DRIVER_DB && cron !== SHORT_NOTICE_EXPIRY_CRON) {
      const promo = promoDb(env);
      if (promo) {
        ctx.waitUntil(
          runPromoRetention(promo, new Date()).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            if (!/no such table/i.test(message)) console.error("promo retention failed", message);
          }),
        );
        // Inert until migration 0010 exists.
        ctx.waitUntil(
          runPromotionalOfferRetention(promo, new Date()).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            if (!/no such table/i.test(message)) console.error("promotional offer retention failed", message);
          }),
        );
      }
    }
    // Unsuccessful pickups: ask Stripe how refunds are getting on. Reads only; never sends one. Inert until migration 0008 exists.
    if (env.DRIVER_DB) {
      ctx.waitUntil(
        refreshIncidentRefunds(env, buildUnsuccessfulPickupDeps(env, { ownerAuthorized: () => false, corsHeaders }, buildDriverJobsDeps(env, { ownerAuthorized: () => false, corsHeaders }))).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          if (!/no such (table|column)/i.test(message)) console.error("incident refund check failed", message);
        }),
      );
    }
    // Ordinary refunds still being followed with Stripe. Reads only; never sends one. Every 15 minutes.
    if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 0) {
      ctx.waitUntil(refreshWatchedRefunds(env).catch((error) => console.error("refund status check failed", error instanceof Error ? error.message : error)));
    }
    // Unsuccessful pickups: remove records past their 6-year retention. Inert until migration 0007 exists.
    if (env.DRIVER_DB && cron !== SHORT_NOTICE_EXPIRY_CRON) {
      ctx.waitUntil(
        purgeExpiredIncidents(env.DRIVER_DB as never, new Date()).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          if (!/no such table/i.test(message)) console.error("incident retention failed", message);
        }),
      );
    }
    // Bespoke quote expiry sweep — no-op unless BESPOKE_QUOTES_ENABLED = "1".
    // Isolated: its own promise and catch, so it cannot affect the jobs below.
    if (env.BESPOKE_QUOTES_ENABLED === "1" && cron === SHORT_NOTICE_EXPIRY_CRON) {
      ctx.waitUntil(
        runBespokeExpirySweep(env, { logPaidBookingCalendar })
          .then((result) => {
            if (result.expired > 0 || result.awaitingPaymentCheck > 0 || result.errors > 0) {
              console.log("Bespoke quote expiry sweep", JSON.stringify(result));
            }
          })
          .catch((error) => console.error("Bespoke quote expiry sweep failed", error)),
      );
    }
    if (env.TRACKING_STORE && shouldRunShortNoticeExpiryCron(cron)) {
      ctx.waitUntil(
        processExpiredShortNoticeResponseWindows(env, new Date(event.scheduledTime),
          async (reference) => { await releaseShortNoticeHoldForReference(env, reference, "terminal_cleanup"); })
          .then((result) => {
            if (result.expired > 0 || result.emailed > 0 || result.errors > 0) {
              console.log("Short-notice response expiry cron", JSON.stringify(result));
            }
          })
          .catch((error) => {
            console.error("Short-notice response expiry cron failed", error);
          }),
      );
    }

    // Four-hour customer journey reminders use the existing five-minute trigger.
    // Other scheduled work keeps its existing hourly cadence.
    if (!cron || cron === "*/5 * * * *") {
      // Live website check (every 15 minutes; a suspected problem every 5). Reads and alerts only.
      ctx.waitUntil(runSiteWatch(env as never, new Date(event.scheduledTime)).then((result) => {
        if (result.problem || result.outcome === "recovered") console.log("Site watch", JSON.stringify(result));
      }).catch((error) => console.error("Site watch failed", error)));
      // Weekly events automation: applies the events list the owner's Claude scheduled task commits
      // to the events-feed branch (checked every 30 min; one small step per tick). No paid services.
      // Off unless EVENTS_AUTOMATION = "1". Never touches pricing, bookings or owner-entered events.
      ctx.waitUntil(
        runEventsAutomationTick(env, new Date(event.scheduledTime)).catch((error) =>
          console.error("Events automation tick failed", error instanceof Error ? error.message : error),
        ),
      );
      ctx.waitUntil(runStripeHoldCaptures(env, new Date(event.scheduledTime)));
      ctx.waitUntil(
        retryApprovedShortNoticeCaptures(env, new Date(event.scheduledTime)).catch((error) =>
          console.error("Approved capture retry cron failed", error),
        ),
      );
      ctx.waitUntil(
        sweepShortNoticeCardHolds(env.TRACKING_STORE, {
          emailOwner: async (subject, body) => {
            await trySendOwnerOperationalEmail(env, { to: ownerInbox(env), subject, body });
          },
          sendCustomerRequestReceived: async (record) => {
            if (record.underMinimumNotice || hasLuggageCapacityHold(record.holdReasons)) {
              await sendShortNoticeRequestReceivedEmail(env, record);
            }
          },
          alertOwner: (record) => alertOwnerApprovalRequest(env, record),
        })
          .then((r) => {
            if (r.released || r.authorised) console.log("Short-notice hold sweep", JSON.stringify(r));
          })
          .catch((error) => console.error("Short-notice hold sweep failed", error)),
      );
      ctx.waitUntil(recoverMeetGreetEmails(env).catch(error => console.error("Meet & Greet queue recovery failed", error)));
      // Reached the card page but didn't pay: alert the owner + "finish your booking" email after 10 minutes.
      ctx.waitUntil(processUnfinishedPayments(env, new Date(event.scheduledTime)).then(result => {
        if (result.alerted || result.errors) console.log("Unfinished payment cron", JSON.stringify(result));
      }).catch(error => console.error("Unfinished payment cron failed", error)));
      ctx.waitUntil(processDueJourneyReminders(env, new Date(event.scheduledTime), emailCentreDeps(env)).then(result => {
        if (result.sent || result.held || result.errors) console.log("Journey reminder cron", JSON.stringify(result));
      }).catch(error => console.error("Journey reminder cron failed", error)));
      ctx.waitUntil(processWhatsAppChatEmails(env, new Date(event.scheduledTime)).then(result => {
        if (result.sent || result.errors) console.log("WhatsApp chat email cron", JSON.stringify(result));
      }).catch(error => console.error("WhatsApp chat email cron failed", error)));
      // Guest Wi-Fi invitation (owner switch, off by default): due invitations, rechecked before sending.
      ctx.waitUntil(processDueTapWifiInvites(env, new Date(event.scheduledTime), {
        getJob: (token) => getTrackingJobForTapWifi(env.TRACKING_STORE!, token),
        bookingStatus: async (job) => job.paymentReference
          ? (await getPaidBookingRecordForTapWifi(env.TRACKING_STORE!, job.paymentReference))?.status ?? null
          : null,
        // Same gate as every migrated email: Email Centre on AND this type in EMAIL_CENTRE_LIVE_TYPES.
        emailCentreOn: () => routeToEmailCentre(env, GUEST_WIFI_EMAIL_TYPE, { to: "", isTest: false }),
        sendEmail: (input) => sendGuestWifiEmailViaCentre(env, emailCentreDeps(env), input),
      }).then(result => {
        if (result.checked) console.log("Guest Wi-Fi invitation cron", JSON.stringify(result));
      }).catch(error => console.error("Guest Wi-Fi invitation cron failed", error)));
      // Google review sequence (owner switch, off by default): one settings read; nothing else unless
      // the sequence is on. Each due stage is claimed before sending and rechecked against the booking.
      ctx.waitUntil(processDueReviewStages(env, new Date(event.scheduledTime), { emailDeps: emailCentreDeps(env) }).then(result => {
        if (result.checked || result.stopped) console.log("Review sequence cron", JSON.stringify(result));
      }).catch(error => console.error("Review sequence cron failed", error)));
      // "Save our details" (off by default): due messages whose customer has an open 24-hour window.
      ctx.waitUntil(processDueSaveOurDetails(env as never, new Date(event.scheduledTime)).then(result => {
        if (result.sent || result.failed || result.dropped) console.log("Save our details cron", JSON.stringify(result));
      }).catch(error => console.error("Save our details cron failed", error)));
      ctx.waitUntil(processWhatsAppFollowUps(env, new Date(event.scheduledTime)).then(result => {
        if (result.sent) console.log("WhatsApp follow-up cron", JSON.stringify(result));
      }).catch(error => console.error("WhatsApp follow-up cron failed", error)));
      ctx.waitUntil(processVoiceFollowUps(env, new Date(event.scheduledTime)).then(result => {
        if (result.sent || result.errors) console.log("Voice follow-up cron", JSON.stringify(result));
      }).catch(error => console.error("Voice follow-up cron failed", error)));
      ctx.waitUntil(processQuoteContactFollowUps(env, new Date(event.scheduledTime), emailCentreDeps(env)).then(result => {
        if (result.sent || result.errors) console.log("Quote follow-up cron", JSON.stringify(result));
      }).catch(error => console.error("Quote follow-up cron failed", error)));
      // Empty Run: retry closing payment pages and sending owner alerts that failed after a cancellation.
      ctx.waitUntil(retryEmptyRunSourceActions(env).then(result => {
        if (result.retried) console.log("Empty Run retry cron", JSON.stringify(result));
      }).catch(error => console.error("Empty Run retry cron failed", error)));
      ctx.waitUntil(processFlightWatch(env, new Date(event.scheduledTime)).then(result => {
        if (result.checked || result.errors) console.log("Flight watch cron", JSON.stringify(result));
      }).catch(error => console.error("Flight watch cron failed", error)));
    }

    if (!shouldRunHourlyScheduledJobs(cron)) return;

    // Deposit bookings: balance links, reminders, payments and automatic cancellation.
    if (env.TRACKING_STORE) {
      ctx.waitUntil(
        processCardBalanceQueue(env, async ({ paymentReference, customerFacingReason, ownerNotes }) => {
          const ownerKey = env.OWNER_ACCESS_KEY?.trim() || env.DRIVER_ACCESS_KEY?.trim() || "";
          const result = await processBookingRefundOrCancel(env, {
            paymentReference,
            // Owner policy (Nov 2026): unpaid balance → cancel and refund the deposit in full.
            cancelBooking: true,
            refundFullRemaining: true,
            actionKind: "cancel_full_refund",
            reasonCategory: "other",
            ownerNotes,
            customerFacingReason,
            idempotencyKey: `card-balance-unpaid-${paymentReference}`,
            confirmOwnerKey: ownerKey,
            initiatedBy: "owner",
          });
          return { ok: result.ok, error: result.error };
        }, new Date(event.scheduledTime))
          .then((result) => {
            if (result.linksSent || result.reminders || result.paid || result.cancelled || result.errors) {
              console.log("Card balance cron", JSON.stringify(result));
            }
          })
          .catch((error) => console.error("Card balance cron failed", error)),
      );
    }

    // Euro reference rate for the Irish meter illustration (#1427). Nothing is requested while the owner's switch is off. Never throws.
    if (env.TRACKING_STORE) ctx.waitUntil(import("./ecb-rate").then((m) => m.refreshEurGbpRate(env.TRACKING_STORE!, new Date(event.scheduledTime))).catch(() => undefined));

    // Google rating + review count for the website badge (refreshes about once a day).
    ctx.waitUntil(
      refreshGoogleReviewSummary(env).catch((error) => console.error("Google review refresh failed", error)),
    );

    // One-off: index bookings made before My bookings existed (no-op once done).
    if (env.TRACKING_STORE) {
      ctx.waitUntil(
        backfillCustomerBookingIndex(env.TRACKING_STORE)
          .then((result) => {
            if (result.ran) console.log("My bookings index backfill", JSON.stringify(result));
          })
          .catch((error) => console.error("My bookings index backfill failed", error)),
      );
    }

    ctx.waitUntil(
      processDueReviewRequests(env).then((result) => {
        if (result.sent > 0 || result.errors > 0) {
          console.log("Review request cron", JSON.stringify(result));
        }
      }),
    );
    // Google review sequence (off by default): delivery news for its emails; once a day, housekeeping
    // and Google's own review count from the figure the website badge already fetched. No-ops until used.
    ctx.waitUntil(refreshReviewSequenceStatuses(env, { emailDeps: emailCentreDeps(env) }).then((result) => {
      if (result.updated) console.log("Review sequence status refresh", JSON.stringify(result));
    }).catch((error) => console.error("Review sequence status refresh failed", error)));
    ctx.waitUntil(runReviewDailyTasks(env, new Date(event.scheduledTime)).catch(() => undefined));
    // Booking-form "No thanks" choices the review store could not take at booking time.
    ctx.waitUntil(retryQueuedBookingReviewNotices(env).then((result) => {
      if (result.recorded || result.waiting) console.log("Review notice retry", JSON.stringify(result));
    }).catch(() => undefined));

    // ~1 hour before pickup: branded “Track Your Driver” reminder (once per job).
    ctx.waitUntil(
      processDueTrackingAvailableReminders(env).then((result) => {
        if (result.sent > 0 || result.errors > 0) {
          console.log("Tracking available reminder cron", JSON.stringify(result));
        }
      }),
    );

    // About 4 hours before a booked airport collection (once per leg).
    // Very early pickups move out of 22:00–07:00 London.
    ctx.waitUntil(
      processDueAirportPickupReminders(env, new Date(), emailCentreDeps(env)).then((result) => {
        if (result.sent > 0 || (result.held ?? 0) > 0 || result.errors > 0) {
          console.log("Airport pickup reminder cron", JSON.stringify(result));
        }
      }),
    );

    // Saved Quote follow-ups: ~24h reminder, ~day-5 final reminder, expire open quotes.
    // Re-checks status before every send; idempotent via sent-at timestamps.
    if (env.TRACKING_STORE) {
      ctx.waitUntil(
        processDueReturnOffers({ ...env, TRACKING_STORE: env.TRACKING_STORE }).then((result) => {
          if (result.sent > 0 || result.errors > 0 || result.scheduled > 0) {
            console.log("Return journey offer cron", JSON.stringify(result));
          }
        }),
      );
      ctx.waitUntil(
        processSavedQuoteReminders({ ...env, TRACKING_STORE: env.TRACKING_STORE }, emailCentreDeps(env)).then((result) => {
          if (
            result.firstReminders > 0 ||
            result.finalReminders > 0 ||
            result.expired > 0 ||
            result.errors > 0
          ) {
            console.log("Saved quote reminder cron", JSON.stringify(result));
          }
        }),
      );
    }

    // Backup when the customer never returns from SumUp / webhook is missed:
    // finalize any PAID pending checkouts (idempotent — no duplicate emails/calendar).
    ctx.waitUntil(
      recoverPaidButUnfinalizedCheckouts({
        env,
        logPaidBookingCalendar,
        preferTestOnePound: true,
        limit: 40,
      })
        .then((result) => {
          if (result.recovered.length > 0) {
            console.log("Paid checkout recovery cron", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("Paid checkout recovery cron failed", error);
        }),
    );

    // Retry recent Google Ads Paid Booking uploads that failed or ran before
    // credentials were configured. Terminal/no-click records remain untouched.
    ctx.waitUntil(
      retryRecentPaidBookingAdsConversions(env)
        .then((result) => {
          if (result.attempted > 0 || result.errors > 0) {
            console.log("Google Ads Paid Booking retry cron", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("Google Ads Paid Booking retry cron failed", error);
        }),
    );

    // Ad Fraud monitoring: prune stale events from recent visitor aggregates (KV TTL is primary).
    ctx.waitUntil(
      runAdFraudRetentionCleanup(env).catch((error) => {
        console.error("Ad fraud retention cron failed", error);
      }),
    );

    // Current London calendar day — one owner quote report at 19:30 London, skip empty days.
    ctx.waitUntil(
      processDailyQuoteReport(env)
        .then((result) => {
          if (result.sent || result.reason === "email_failed") {
            console.log("Daily quote report cron", JSON.stringify(result));
          }
        })
        .catch((error) => {
          console.error("Daily quote report cron failed", error);
        }),
    );
  },
};
