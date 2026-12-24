const express = require('express');
const router = express.Router();
const { authenticate, requireAdmin } = require('../middleware/auth.middleware');
const documentUpload = require('../middleware/documentUpload.middleware');
const { verifyDocument } = require('../middleware/verifyFileContent.middleware');
const {
  listExperts,
  approveExpert,
  rejectExpert,
  setHealthClassification,
  approveLanguage,
  rejectLanguage,
  toggleApproval,
  sendPasswordReset,
  resendVerification,
  manuallyVerify,
  suspendExpert,
  reactivateExpert,
  requestChanges,
  exportTaxData,
  exportExperts,
  getExpertYearlySummary,
  getExpertDetail,
  listExpertBookings,
  manualRefund,
  listAllBookings,
  getBookingDetail,
  adminCancelBooking,
  markBookingDisputed,
  updateBookingNote,
  getLegalDocuments,
  bumpLegalDocument,
  getAuditLog,
  gdprDeleteExpert,
  getParentDetail,
  listParents,
  exportParents,
  listParentBookings,
  activateParent,
  suspendParent,
  getParentSuspensionPreview,
  gdprDeleteParent,
  listTransactions,
  exportTransactionsXlsx,
  getRefundLog,
  retryTransfer,
  markTransferResolved,
  approveProfileDraft,
  rejectProfileDraft,
  approveService,
  rejectService,
  sendParentPasswordReset,
  resendParentVerification,
  manuallyVerifyParent,
  getAdminNotifications,
  getParentComplianceList,
  webflowSyncExpert,
  webflowSyncAll,
  listWebflowSyncFailures,
  retryWebflowSyncFailure,
  retryAllWebflowSyncFailures,
} = require('../controllers/admin.controller');

// All admin routes require authentication + admin role.
// NOTE: GET /admin/experts used to be public (authenticateOptional) and returned full
// business_info (decrypted IBAN, TIN, DOB) + document URLs to anonymous callers.
// The public expert list is GET /experts — keep this one admin-only.
router.use(authenticate, requireAdmin);

router.get('/experts', listExperts);

// ── Notifications ─────────────────────────────────────────────────────────────
router.get('/notifications', getAdminNotifications);

// ── Status actions ────────────────────────────────────────────────────────────
router.post('/experts/:id/approve',              approveExpert);
router.post('/experts/:id/reject',               rejectExpert);
router.patch('/experts/:id/health-classification', setHealthClassification);
router.post('/experts/:id/languages/approve',    approveLanguage);
router.post('/experts/:id/languages/reject',     rejectLanguage);
router.patch('/experts/:id/toggle',    toggleApproval);
router.post('/experts/:id/suspend',    suspendExpert);
router.post('/experts/:id/reactivate', reactivateExpert);

// ── Moderation actions ────────────────────────────────────────────────────────
router.post('/experts/:id/request-changes', requestChanges);   // send revision note + set CHANGES_REQUESTED

// ── Profile draft review ──────────────────────────────────────────────────────
router.post('/experts/:id/draft/approve', approveProfileDraft);
router.post('/experts/:id/draft/reject',  rejectProfileDraft);

// ── Service review ─────────────────────────────────────────────────────────
router.post('/services/:id/approve', approveService);
router.post('/services/:id/reject',  rejectService);

// ── Support tools ─────────────────────────────────────────────────────────────
router.post('/experts/:id/send-password-reset',  sendPasswordReset);
router.post('/experts/:id/resend-verification',  resendVerification);
router.post('/experts/:id/verify',               manuallyVerify);

// ── Expert list export ────────────────────────────────────────────────────────
router.get('/experts/export', exportExperts);

// ── Expert detail (single) ────────────────────────────────────────────────────
router.get('/experts/:id', getExpertDetail);

// ── Tax export ────────────────────────────────────────────────────────────────
router.get('/experts/:id/tax-export',       exportTaxData);
router.get('/experts/:id/yearly-summary',   getExpertYearlySummary);

// ── GDPR ──────────────────────────────────────────────────────────────────────
router.post('/experts/:id/gdpr-delete', gdprDeleteExpert);

// ── Bookings ──────────────────────────────────────────────────────────────────
router.get('/bookings',              listExpertBookings);   // ?expertId=X  (existing — expert detail tab)
router.get('/bookings/all',          listAllBookings);      // platform-wide list with search/filter/pagination
router.get('/bookings/:id',          getBookingDetail);
router.post('/bookings/:id/refund',  manualRefund);
router.post('/bookings/:id/cancel',  adminCancelBooking);
router.post('/bookings/:id/dispute',               markBookingDisputed);
router.put('/bookings/:id/note',                   updateBookingNote);
router.post('/bookings/:id/retry-transfer',        retryTransfer);
router.post('/bookings/:id/mark-transfer-resolved', markTransferResolved);

// ── Legal documents ───────────────────────────────────────────────────────────
router.get('/legal-documents',      getLegalDocuments);
router.post('/legal-documents/bump', documentUpload.fields([{ name: 'document_en', maxCount: 1 }, { name: 'document_it', maxCount: 1 }]), verifyDocument, bumpLegalDocument);

// ── Audit log ─────────────────────────────────────────────────────────────────
router.get('/audit-log', getAuditLog);   // ?entityId=X&entityType=EXPERT&page=1

// ── Parent list ───────────────────────────────────────────────────────────────
router.get('/parents',        listParents);
router.get('/parents/export', exportParents);

// ── Parent detail (single) ────────────────────────────────────────────────────
router.get('/parents/:id', getParentDetail);

// ── Parent bookings ───────────────────────────────────────────────────────────
router.get('/parents/:id/bookings', listParentBookings);

// ── Parent support tools ──────────────────────────────────────────────────────
router.post('/parents/:id/send-password-reset', sendParentPasswordReset);
router.post('/parents/:id/resend-verification', resendParentVerification);
router.post('/parents/:id/verify',              manuallyVerifyParent);

// ── Parent status actions ─────────────────────────────────────────────────────
router.get('/parents/:id/suspension-preview', getParentSuspensionPreview);
router.post('/parents/:id/activate', activateParent);
router.post('/parents/:id/suspend',  suspendParent);

// ── Parent GDPR ───────────────────────────────────────────────────────────────
router.post('/parents/:id/gdpr-delete', gdprDeleteParent);

// ── Compliance ────────────────────────────────────────────────────────────────
router.get('/compliance/parents', getParentComplianceList);

// ── Webflow sync ──────────────────────────────────────────────────────────────
router.post('/experts/:id/webflow-sync', webflowSyncExpert);
router.post('/webflow/sync-all',         webflowSyncAll);

// ── Webflow sync health (dead-letter queue) ───────────────────────────────────
router.get('/webflow/failures',                listWebflowSyncFailures);
router.post('/webflow/failures/:id/retry',      retryWebflowSyncFailure);
router.post('/webflow/failures/retry-bulk',     retryAllWebflowSyncFailures);

// ── Transactions (Payment Overview) ──────────────────────────────────────────
router.get('/transactions',        listTransactions);
router.get('/transactions/export', exportTransactionsXlsx);
router.get('/refund-log',          getRefundLog);

module.exports = router;
