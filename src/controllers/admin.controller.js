const crypto = require("crypto");
const { signExpertDocuments } = require('../utils/signedUrl');
const ExcelJS = require("exceljs");
const { uploadFile, deleteFile } = require("../utils/storage");
const { decryptIban } = require("../utils/encryption");
const { logAudit }   = require("../utils/auditLog");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const prisma = require("../prisma/client");
const webflowService = require("../services/webflow.service");
const { createRefundWithFallback } = require("../utils/stripeRefund");
const { getLegalDocLinks } = require("../utils/legalDocLinks");
const { cascadesToServices, cascadeServiceWhere } = require("../constants/format");
const { refundTierPercent, refundTierLabel, isEventService } = require("../utils/refundPolicy");
const {
  sendPasswordResetEmail,
  sendVerificationEmail,
  sendChangesRequestedEmail,
  sendRefundNotificationToParent,
  sendRefundNotificationToExpert,
  sendParentSuspendedEmail,
  sendPlatformCancellationEmailToExpert,
  sendPlatformCancellationEmailToParent,
  sendLegalDocumentUpdatedEmail,
} = require("../utils/email");

const PAGE_LIMIT = 10;
const VALID_STATUSES = [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "SUSPENDED",
  "CHANGES_REQUESTED",
];
const VALID_QUALIFICATION_TYPES = [
  "LACTATION_CONSULTANT",
  "BREASTFEEDING_COUNSELLOR",
  "INFANT_SLEEP_CONSULTANT",
  "DOULA",
  "MIDWIFE",
  "BABY_OSTEOPATH",
  "PAEDIATRIC_NUTRITIONIST",
  "EARLY_YEARS_SPECIALIST",
  "POSTNATAL_PHYSIOTHERAPIST",
  "PARENTING_COACH",
  "DIETITIAN",
  "PEDAGOGIST",
  "OTHER",
];
const VALID_CLUSTERS = ["FOR_PARENTS", "FOR_BABY", "FOR_FAMILY", "PACKAGE", "GIFT", "EVENT"];

// ─── Expert list ──────────────────────────────────────────────────────────────

async function listExperts(req, res) {
  // Role check, not just "has a token": any logged-in parent used to hit the admin branch.
  const isAdmin = req.user?.role === "ADMIN";

  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(
    100,
    Math.max(1, parseInt(req.query.limit) || PAGE_LIMIT)
  );
  const skip = (page - 1) * limit;
  const { status, search, city, qualification, cluster, from, to } = req.query;

  const baseWhere = { user: { role: "EXPERT" } };
  const where = { ...baseWhere };

  if (isAdmin) {
    if (status === "DELETED") {
      where.user = { ...where.user, account_deleted: true };
    } else if (status && VALID_STATUSES.includes(status)) {
      where.status = status;
      if (status === "SUSPENDED") {
        where.user = { ...where.user, account_deleted: false };
      }
    }
  } else {
    // Public callers may only ever see approved experts
    where.status = "APPROVED";
  }

  if (search?.trim()) {
    where.user = {
      ...where.user,
      name: { contains: search.trim(), mode: "insensitive" },
    };
  }
  if (city?.trim()) {
    where.address_city = { contains: city.trim(), mode: "insensitive" };
  }
  if (qualification && VALID_QUALIFICATION_TYPES.includes(qualification)) {
    where.qualifications = { some: { type: qualification } };
  }
  if (cluster && VALID_CLUSTERS.includes(cluster)) {
    where.services = { some: { cluster } };
  }
  if (isAdmin && (from || to)) {
    where.user = {
      ...where.user,
      created_at: {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to   ? { lte: new Date(to + "T23:59:59.999Z") } : {}),
      },
    };
  }

  // filterWhere: non-status filters only, used for accurate per-status counts
  const filterWhere = { user: { role: "EXPERT" } };
  if (search?.trim()) {
    filterWhere.user = { ...filterWhere.user, name: { contains: search.trim(), mode: "insensitive" } };
  }
  if (city?.trim()) {
    filterWhere.address_city = { contains: city.trim(), mode: "insensitive" };
  }
  if (qualification && VALID_QUALIFICATION_TYPES.includes(qualification)) {
    filterWhere.qualifications = { some: { type: qualification } };
  }
  if (cluster && VALID_CLUSTERS.includes(cluster)) {
    filterWhere.services = { some: { cluster } };
  }
  if (isAdmin && (from || to)) {
    filterWhere.user = {
      ...filterWhere.user,
      created_at: {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to   ? { lte: new Date(to + "T23:59:59.999Z") } : {}),
      },
    };
  }

  const adminInclude = {
    user: {
      select: {
        name: true,
        email: true,
        created_at: true,
        is_verified: true,
        login_attempts: true,
        locked_until: true,
        account_deleted: true,
      },
    },
    qualifications: { orderBy: { created_at: "asc" } },
    certifications: { orderBy: { created_at: "asc" } },
    insurance: true,
    business_info: true,
    services: { orderBy: { sort_order: "asc" } },
    // Real bookings only — an unpaid PENDING_PAYMENT checkout hold isn't one (and the Bookings tab list excludes it too).
    _count: { select: { bookings: { where: { status: { not: "PENDING_PAYMENT" } } } } },
  };

  const publicInclude = {
    user: {
      select: {
        name: true,
      },
    },
    qualifications: { orderBy: { created_at: "asc" } },
    certifications: { orderBy: { created_at: "asc" } },
    business_info: true,
    services: { orderBy: { sort_order: "asc" } },
  };

  const include = isAdmin ? adminInclude : publicInclude;

  try {
    if (isAdmin) {
      const [
        total,
        data,
        pendingCount,
        approvedCount,
        rejectedCount,
        suspendedCount,
        changesCount,
        deletedCount,
      ] = await Promise.all([
        prisma.expert.count({ where }),
        prisma.expert.findMany({
          where,
          include,
          orderBy: [{ user: { created_at: "desc" } }, { id: "desc" }], // newest joined first
          skip,
          take: limit,
        }),
        prisma.expert.count({ where: { ...filterWhere, status: "PENDING" } }),
        prisma.expert.count({ where: { ...filterWhere, status: "APPROVED" } }),
        prisma.expert.count({ where: { ...filterWhere, status: "REJECTED" } }),
        prisma.expert.count({ where: { ...filterWhere, user: { ...filterWhere.user, account_deleted: false }, status: "SUSPENDED" } }),
        prisma.expert.count({ where: { ...filterWhere, status: "CHANGES_REQUESTED" } }),
        prisma.expert.count({ where: { ...filterWhere, user: { ...filterWhere.user, account_deleted: true } } }),
      ]);

      data.forEach((e) => {
        if (e.business_info?.iban) e.business_info.iban = decryptIban(e.business_info.iban);
        signExpertDocuments(e);
      });

      // DAC7 threshold flags — single batch query for all experts on this page.
      const dac7Year = new Date().getFullYear();
      const dac7From = new Date(`${dac7Year}-01-01T00:00:00.000Z`);
      const dac7To   = new Date(`${dac7Year + 1}-01-01T00:00:00.000Z`);
      const dac7Stats = await prisma.booking.groupBy({
        by:    ["expert_id"],
        where: {
          expert_id:    { in: data.map((e) => e.id) },
          status:       { in: ["CONFIRMED", "COMPLETED"] },
          scheduled_at: { gte: dac7From, lt: dac7To },
        },
        _count: { id: true },
        _sum:   { amount: true },
      });
      const dac7Map = new Map(dac7Stats.map((s) => [s.expert_id, s]));

      // Pending payout flags — one batch query for all experts on this page.
      const payoutStats = await prisma.booking.groupBy({
        by:    ["expert_id"],
        where: {
          expert_id:       { in: data.map((e) => e.id) },
          transfer_status: "pending",
        },
        _count: { id: true },
      });
      const payoutMap = new Map(payoutStats.map((s) => [s.expert_id, s._count.id]));

      data.forEach((e) => {
        const s       = dac7Map.get(e.id);
        const txCount = s?._count?.id ?? 0;
        const gross   = parseFloat(s?._sum?.amount ?? 0);
        e.dac7 = {
          year:              dac7Year,
          transaction_count: txCount,
          gross_earnings:    gross,
          currency:          e.currency || "EUR",
          threshold_reached: txCount >= 30 || gross >= 2000,
        };
        e.pending_payout_count = payoutMap.get(e.id) ?? 0;
      });

      return res.json({
        data,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
        counts: {
          all:
            pendingCount +
            approvedCount +
            rejectedCount +
            suspendedCount +
            changesCount +
            deletedCount,
          PENDING: pendingCount,
          APPROVED: approvedCount,
          REJECTED: rejectedCount,
          SUSPENDED: suspendedCount,
          CHANGES_REQUESTED: changesCount,
          DELETED: deletedCount,
        },
      });
    } else {
      const [total, data] = await Promise.all([
        prisma.expert.count({ where }),
        prisma.expert.findMany({
          where,
          include,
          orderBy: { id: "asc" },
          skip,
          take: limit,
        }),
      ]);

      data.forEach((e) => {
        if (e.business_info?.iban) e.business_info.iban = decryptIban(e.business_info.iban);
      });

      return res.json({
        data,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      });
    }
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Status actions ───────────────────────────────────────────────────────────

async function approveExpert(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });

    if (!expert.stripe_onboarding_complete) {
      return res.status(409).json({
        error: "This expert has not completed Stripe onboarding. They must connect their payment account and have card_payments activated before they can be approved.",
        code: "STRIPE_ONBOARDING_INCOMPLETE",
      });
    }

    // Without weekly availability the profile goes live with nothing bookable.
    const availabilityCount = await prisma.availability.count({ where: { expert_id: expert.id } });
    if (availabilityCount === 0) {
      return res.status(409).json({
        error: "This expert has not added any availability. They must set their weekly availability before they can be approved.",
        code: "AVAILABILITY_REQUIRED",
      });
    }

    // Booking flow spec v1.7 §7.1 — admin-set, no default, mandatory before approval.
    if (expert.is_health_professional === null) {
      return res.status(409).json({
        error: "This expert's professional classification (regulated health profession — yes/no) has not been set yet. Set it before approving.",
        code: "HEALTH_CLASSIFICATION_REQUIRED",
      });
    }

    const updated = await prisma.expert.update({
      where: { id: parseInt(id) },
      data: {
        status: "APPROVED",
        change_request_note: null,
        change_requested_at: null,
      },
    });
    await logAudit(req.user.id, "APPROVE", "EXPERT", parseInt(id));
    webflowService.syncExpert(parseInt(id))
      .then(() => webflowService.syncExpertServices(parseInt(id)))
      .catch(err => console.error("[Webflow] Sync after approve failed:", err.message));
    return res.json({ message: "Expert approved", expert: updated });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// PATCH /admin/experts/:id/health-classification — body: { is_health_professional: boolean }
// Booking flow spec v1.7 §7.1: admin-only source of truth, never derived from
// qualification type/title/anything the expert enters, and must remain
// changeable after approval.
async function setHealthClassification(req, res) {
  const { id } = req.params;
  const { is_health_professional } = req.body;

  if (typeof is_health_professional !== "boolean") {
    return res.status(400).json({ error: "is_health_professional must be a boolean" });
  }

  try {
    const expert = await prisma.expert.findUnique({ where: { id: parseInt(id) } });
    if (!expert) return res.status(404).json({ error: "Expert not found" });

    const updated = await prisma.expert.update({
      where: { id: parseInt(id) },
      data: { is_health_professional },
    });
    await logAudit(
      req.user.id,
      "SET_HEALTH_CLASSIFICATION",
      "EXPERT",
      parseInt(id),
      `Professional classification set to ${is_health_professional ? "regulated health profession" : "not a regulated health profession"}.`,
    );
    return res.json({ message: "Professional classification updated", expert: updated });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function rejectExpert(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    const updated = await prisma.expert.update({
      where: { id: parseInt(id) },
      data: { status: "REJECTED" },
    });
    await logAudit(req.user.id, "REJECT", "EXPERT", parseInt(id));
    return res.json({ message: "Expert rejected", expert: updated });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// Toggle: APPROVED ↔ REJECTED (legacy — keep for backward compat)
async function toggleApproval(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    const newStatus = expert.status === "APPROVED" ? "REJECTED" : "APPROVED";
    const updated = await prisma.expert.update({
      where: { id: parseInt(id) },
      data: { status: newStatus },
    });
    await logAudit(
      req.user.id,
      newStatus === "APPROVED" ? "APPROVE" : "REJECT",
      "EXPERT",
      parseInt(id)
    );
    if (newStatus === "APPROVED") {
      webflowService.syncExpert(parseInt(id))
        .then(() => webflowService.syncExpertServices(parseInt(id)))
        .catch(err => console.error("[Webflow] Sync after toggle-approve failed:", err.message));
    } else {
      webflowService.archiveExpert(parseInt(id))
        .catch(err => console.error("[Webflow] Archive after toggle-reject failed:", err.message));
    }
    return res.json({
      message: `Expert ${newStatus === "APPROVED" ? "approved" : "rejected"}`,
      expert: updated,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function suspendExpert(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      select: { id: true, user_id: true, status: true },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    if (expert.status === "SUSPENDED") {
      return res.status(400).json({ error: "Expert is already suspended." });
    }

    // Block suspension while the expert has upcoming confirmed bookings.
    // Parents have paid for these sessions and the expert must be available
    // to fulfil them. Cancel or reschedule those bookings before suspending.
    const upcomingCount = await prisma.booking.count({
      where: {
        expert_id: expert.id,
        status: "CONFIRMED",
        scheduled_at: { gt: new Date() },
      },
    });
    if (upcomingCount > 0) {
      return res.status(409).json({
        error: `This expert has ${upcomingCount} upcoming confirmed booking${upcomingCount !== 1 ? "s" : ""}. Cancel or reschedule ${upcomingCount !== 1 ? "them" : "it"} before suspending.`,
        code: "UPCOMING_BOOKINGS",
        upcoming_booking_count: upcomingCount,
      });
    }

    const [updated] = await Promise.all([
      prisma.expert.update({
        where: { id: parseInt(id) },
        data: { status: "SUSPENDED", is_published: false },
      }),
      // Force immediate logout — existing sessions can no longer be refreshed
      prisma.refreshToken.deleteMany({ where: { user_id: expert.user_id } }),
    ]);

    await logAudit(req.user.id, "SUSPEND", "EXPERT", parseInt(id));
    webflowService.archiveExpert(parseInt(id))
      .catch(err => console.error("[Webflow] Archive after suspend failed:", err.message));
    return res.json({ message: "Expert suspended", expert: updated });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function reactivateExpert(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    if (expert.status !== "SUSPENDED") {
      return res.status(400).json({ error: "Expert is not suspended." });
    }
    const updated = await prisma.expert.update({
      where: { id: parseInt(id) },
      data: { status: "APPROVED", is_published: true },
    });
    await logAudit(req.user.id, "REACTIVATE", "EXPERT", parseInt(id));
    webflowService.syncExpert(parseInt(id))
      .then(() => webflowService.syncExpertServices(parseInt(id)))
      .catch(err => console.error("[Webflow] Sync after reactivate failed:", err.message));
    return res.json({ message: "Expert reactivated", expert: updated });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Request changes ──────────────────────────────────────────────────────────

async function requestChanges(req, res) {
  const { id } = req.params;
  const { note } = req.body;

  if (!note || !note.trim()) {
    return res
      .status(400)
      .json({ error: "A note explaining the required changes is required." });
  }
  if (note.trim().length > 2000) {
    return res
      .status(400)
      .json({ error: "Note must be 2000 characters or fewer." });
  }

  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: { user: true },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });

    // Only meaningful for experts still in the review pipeline
    const allowedStatuses = ["PENDING", "APPROVED", "CHANGES_REQUESTED"];
    if (!allowedStatuses.includes(expert.status)) {
      return res.status(400).json({
        error: `Cannot request changes on a ${expert.status.toLowerCase()} account.`,
      });
    }

    const trimmedNote = note.trim();

    await prisma.expert.update({
      where: { id: parseInt(id) },
      data: {
        status: "CHANGES_REQUESTED",
        change_request_note: trimmedNote,
        change_requested_at: new Date(),
      },
    });

    sendChangesRequestedEmail({
      to: expert.user.email,
      name: expert.user.name,
      note: trimmedNote,
      language: expert.user.language,
    }).catch((err) =>
      console.error(
        "[ADMIN] Failed to send changes-requested email:",
        err.message
      )
    );

    await logAudit(
      req.user.id,
      "REQUEST_CHANGES",
      "EXPERT",
      parseInt(id),
      trimmedNote
    );

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Support tools ────────────────────────────────────────────────────────────

async function sendPasswordReset(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: { user: true },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });

    const resetToken = crypto.randomBytes(32).toString("hex");
    const resetTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await prisma.user.update({
      where: { id: expert.user_id },
      data: {
        reset_token: resetToken,
        reset_token_expires_at: resetTokenExpiresAt,
      },
    });

    sendPasswordResetEmail({
      to: expert.user.email,
      name: expert.user.name,
      resetToken,
      language: expert.user.language,
    }).catch((err) =>
      console.error("Failed to send password reset email:", err.message)
    );

    await logAudit(req.user.id, "SEND_PASSWORD_RESET", "EXPERT", parseInt(id));

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function resendVerification(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: { user: true },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });

    if (expert.user.is_verified) {
      return res
        .status(400)
        .json({ error: "Expert email is already verified." });
    }

    const verificationCode = crypto.randomBytes(32).toString("hex");
    const verificationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await prisma.user.update({
      where: { id: expert.user_id },
      data: {
        verification_code: verificationCode,
        verification_expires_at: verificationExpiresAt,
      },
    });

    sendVerificationEmail({
      to: expert.user.email,
      name: expert.user.name,
      userId: expert.user_id,
      verificationCode,
      language: expert.user.language,
    }).catch((err) =>
      console.error("Failed to resend verification email:", err.message)
    );

    await logAudit(req.user.id, "RESEND_VERIFICATION", "EXPERT", parseInt(id));

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function manuallyVerify(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: { user: true },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });

    if (expert.user.is_verified) {
      return res
        .status(400)
        .json({ error: "Expert email is already verified." });
    }

    await prisma.user.update({
      where: { id: expert.user_id },
      data: {
        is_verified: true,
        verification_code: null,
        verification_expires_at: null,
      },
    });

    await logAudit(req.user.id, "MANUAL_VERIFY", "EXPERT", parseInt(id));

    return res.json({ verified: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent support tools ─────────────────────────────────────────────────────

async function sendParentPasswordReset(req, res) {
  const { id } = req.params;
  try {
    const user = await prisma.user.findUnique({ where: { id: parseInt(id) } });
    if (!user || user.role !== "PARENT") return res.status(404).json({ error: "Parent not found" });

    const resetToken = crypto.randomBytes(32).toString("hex");
    const resetTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: { reset_token: resetToken, reset_token_expires_at: resetTokenExpiresAt },
    });

    sendPasswordResetEmail({ to: user.email, name: user.name, resetToken, language: user.language })
      .catch((err) => console.error("Failed to send parent password reset email:", err.message));

    await logAudit(req.user.id, "SEND_PASSWORD_RESET", "PARENT", parseInt(id));

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function resendParentVerification(req, res) {
  const { id } = req.params;
  try {
    const user = await prisma.user.findUnique({ where: { id: parseInt(id) } });
    if (!user || user.role !== "PARENT") return res.status(404).json({ error: "Parent not found" });

    if (user.is_verified) {
      return res.status(400).json({ error: "Parent email is already verified." });
    }

    const verificationCode = crypto.randomBytes(32).toString("hex");
    const verificationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: { verification_code: verificationCode, verification_expires_at: verificationExpiresAt },
    });

    sendVerificationEmail({ to: user.email, name: user.name, userId: user.id, verificationCode, language: user.language })
      .catch((err) => console.error("Failed to resend parent verification email:", err.message));

    await logAudit(req.user.id, "RESEND_VERIFICATION", "PARENT", parseInt(id));

    return res.json({ sent: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function manuallyVerifyParent(req, res) {
  const { id } = req.params;
  try {
    const user = await prisma.user.findUnique({ where: { id: parseInt(id) } });
    if (!user || user.role !== "PARENT") return res.status(404).json({ error: "Parent not found" });

    if (user.is_verified) {
      return res.status(400).json({ error: "Parent email is already verified." });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { is_verified: true, verification_code: null, verification_expires_at: null },
    });

    await logAudit(req.user.id, "MANUAL_VERIFY", "PARENT", parseInt(id));

    return res.json({ verified: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Tax XLSX export ────────────────────────────────────────────────────────

async function exportTaxData(req, res) {
  const { id } = req.params;
  const year = parseInt(req.query.year);
  if (!year || year < 2000 || year > 2100) {
    return res.status(400).json({ error: 'Valid year query parameter is required.' });
  }

  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: {
        user: { select: { name: true, email: true, created_at: true } },
        business_info: true,
      },
    });
    if (!expert) return res.status(404).json({ error: 'Expert not found' });

    const yearStart = new Date(`${year}-01-01T00:00:00.000Z`);
    const yearEnd   = new Date(`${year + 1}-01-01T00:00:00.000Z`);

    const bookings = await prisma.booking.findMany({
      where: {
        expert_id:    expert.id,
        status:       { in: ['CONFIRMED', 'COMPLETED', 'REFUNDED'] },
        scheduled_at: { gte: yearStart, lt: yearEnd },
      },
      include: { service: { select: { title: true } } },
      orderBy: { scheduled_at: 'asc' },
    });

    const bi  = expert.business_info;
    const cur = expert.currency || 'EUR';

    // ── Shared styles ─────────────────────────────────────────────────────────
    const HDR_FILL  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD6E0D7' } };
    const SECT_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F4F0' } };
    const BOLD      = { bold: true };
    const MONEY_FMT = '#,##0.00';

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Sage Nest Admin';
    workbook.created = new Date();

    // ── Sheet 1: Expert Info ─────────────────────────────────────────────────
    const infoSheet = workbook.addWorksheet('Expert Info');
    infoSheet.columns = [
      { key: 'label', width: 26 },
      { key: 'value', width: 44 },
    ];

    const addInfoSection = (title) => {
      const r = infoSheet.addRow([title, '']);
      r.font = BOLD;
      r.fill = SECT_FILL;
    };
    const addInfoRow = (label, value) => {
      const r = infoSheet.addRow([label, value ?? '']);
      r.getCell(1).font = { color: { argb: 'FF555555' } };
    };

    addInfoSection(`Expert Tax Report — ${year}`);
    addInfoRow('Generated', new Date().toISOString().split('T')[0]);
    infoSheet.addRow([]);

    addInfoSection('Expert Identity');
    addInfoRow('Name',   expert.user?.name  || '');
    addInfoRow('Email',  expert.user?.email || '');
    addInfoRow('Joined', expert.user?.created_at
      ? new Date(expert.user.created_at).toISOString().split('T')[0]
      : '');
    addInfoRow('Payout Currency', cur);
    infoSheet.addRow([]);

    addInfoSection('Business Information');
    if (bi) {
      addInfoRow('Entity Type',       bi.entity_type === 'INDIVIDUAL' ? 'Individual' : 'Company / Legal Entity');
      addInfoRow('Full Legal Name',   bi.legal_name          || '');
      if (bi.entity_type === 'INDIVIDUAL' && bi.date_of_birth) {
        addInfoRow('Date of Birth', new Date(bi.date_of_birth).toISOString().split('T')[0]);
      }
      addInfoRow('TIN',               bi.tin                 || '');
      addInfoRow('VAT Number',        bi.vat_number          || '');
      if (bi.company_reg_number) addInfoRow('Company Reg. Number', bi.company_reg_number);
      addInfoRow('Street',            bi.address_street      || '');
      addInfoRow('City',              bi.address_city        || '');
      addInfoRow('Postal Code',       bi.address_postal_code || '');
      addInfoRow('Country',           bi.address_country     || '');
      addInfoRow('IBAN',              decryptIban(bi.iban)   || '');
      addInfoRow('Business Email',    bi.business_email      || '');
      if (bi.municipality)     addInfoRow('Municipality',     bi.municipality);
      if (bi.business_address) addInfoRow('Business Address', bi.business_address);
    } else {
      infoSheet.addRow(['No business information on file', '']).font = { italic: true, color: { argb: 'FF888888' } };
    }

    // ── Sheet 2: Payments ────────────────────────────────────────────────────
    const paySheet = workbook.addWorksheet(`Payments ${year}`);
    paySheet.columns = [
      { header: 'Booking ID',        key: 'booking_id',     width: 12 },
      { header: 'Date',              key: 'date',           width: 14 },
      { header: 'Service',           key: 'service',        width: 32 },
      { header: 'Duration (min)',    key: 'duration',       width: 15 },
      { header: `Gross Amount (${cur})`,  key: 'gross',        width: 17, style: { numFmt: MONEY_FMT } },
      { header: `Platform Fee (${cur})`,  key: 'fee',          width: 17, style: { numFmt: MONEY_FMT } },
      { header: `Net Payout (${cur})`,    key: 'net',          width: 17, style: { numFmt: MONEY_FMT } },
      { header: 'Status',            key: 'status',         width: 13 },
      { header: `Refund Amount (${cur})`, key: 'refundAmount', width: 17, style: { numFmt: MONEY_FMT } },
      { header: 'Refund Date',       key: 'refundDate',     width: 14 },
      { header: 'Stripe Refund ID',  key: 'stripeRefundId', width: 30 },
    ];

    const hdrRow = paySheet.getRow(1);
    hdrRow.font      = BOLD;
    hdrRow.fill      = HDR_FILL;
    hdrRow.alignment = { horizontal: 'center', vertical: 'middle' };
    hdrRow.height    = 18;

    let totalGross = 0, totalFee = 0, totalNet = 0, totalRefund = 0;

    for (const b of bookings) {
      const gross  = parseFloat(b.amount       || 0);
      const fee    = parseFloat(b.platform_fee || 0);
      const net    = gross - fee;
      const refAmt = b.refund_amount != null ? parseFloat(b.refund_amount) : null;

      totalGross  += gross;
      totalFee    += fee;
      totalNet    += net;
      if (refAmt != null) totalRefund += refAmt;

      paySheet.addRow({
        booking_id:     b.id,
        date:           new Date(b.scheduled_at).toISOString().split('T')[0],
        service:        b.service?.title || '',
        duration:       b.duration_minutes,
        gross,
        fee,
        net,
        status:         b.status,
        refundAmount:   refAmt,
        refundDate:     b.refunded_at ? new Date(b.refunded_at).toISOString().split('T')[0] : '',
        stripeRefundId: b.stripe_refund_id || '',
      });
    }

    // Totals row
    paySheet.addRow({});
    const totRow = paySheet.addRow({
      date:         'TOTALS',
      service:      `${bookings.length} booking${bookings.length !== 1 ? 's' : ''}`,
      gross:        totalGross,
      fee:          totalFee,
      net:          totalNet,
      refundAmount: totalRefund > 0 ? totalRefund : null,
    });
    totRow.font = BOLD;
    totRow.fill = SECT_FILL;

    // ── Stream response ───────────────────────────────────────────────────────
    const safeName = (expert.user?.name || `expert-${id}`)
      .replace(/[^a-z0-9]/gi, '_')
      .toLowerCase();

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="tax_report_${safeName}_${year}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('[exportTaxData]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Server error' });
    }
  }
}

// ─── Expert detail (single) ───────────────────────────────────────────────────

async function getExpertDetail(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: {
        user: {
          select: {
            name: true,
            email: true,
            phone: true,
            created_at: true,
            is_verified: true,
            login_attempts: true,
            locked_until: true,
            account_deleted: true,
          },
        },
        qualifications: { orderBy: { created_at: "asc" } },
        certifications: { orderBy: { created_at: "asc" } },
        insurance: true,
        business_info: true,
        services: { orderBy: { sort_order: "asc" }, include: { draft: true } },
        profile_draft: true,
        // Real bookings only — an unpaid PENDING_PAYMENT checkout hold isn't one (and the Bookings tab list excludes it too).
        _count: { select: { bookings: { where: { status: { not: "PENDING_PAYMENT" } } } } },
      },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    expert.has_availability = (await prisma.availability.count({ where: { expert_id: expert.id } })) > 0;
    if (expert.business_info?.iban) {
      expert.business_info.iban = decryptIban(expert.business_info.iban);
    }
    signExpertDocuments(expert);

    // DAC7 threshold check for the current calendar year.
    // Threshold: 30+ qualifying transactions OR gross earnings >= 2,000. The DAC7
    // directive threshold is EUR 2,000; bookings are aggregated in the expert's
    // own currency (a single expert only ever transacts in one currency), so for
    // non-EUR experts this 2,000 comparison is an approximation — the FX-adjusted
    // equivalent should be confirmed with the tax adviser.
    const dac7Year = new Date().getFullYear();
    const dac7From = new Date(`${dac7Year}-01-01T00:00:00.000Z`);
    const dac7To   = new Date(`${dac7Year + 1}-01-01T00:00:00.000Z`);
    const dac7Agg  = await prisma.booking.aggregate({
      where: {
        expert_id: expert.id,
        status:    { in: ["CONFIRMED", "COMPLETED"] },
        scheduled_at: { gte: dac7From, lt: dac7To },
      },
      _count: { id: true },
      _sum:   { amount: true },
    });
    const dac7TxCount = dac7Agg._count.id;
    const dac7Gross   = parseFloat(dac7Agg._sum.amount ?? 0);
    const byTx       = dac7TxCount >= 30;
    const byEarnings = dac7Gross   >= 2000;
    expert.dac7 = {
      year:              dac7Year,
      transaction_count: dac7TxCount,
      gross_earnings:    dac7Gross,
      currency:          expert.currency || "EUR",
      threshold_reached: byTx || byEarnings,
      threshold_reason:  byTx && byEarnings ? "both"
                       : byTx              ? "transactions"
                       : byEarnings        ? "earnings"
                       : null,
    };

    expert.pending_payout_count = await prisma.booking.count({
      where: { expert_id: expert.id, transfer_status: "pending" },
    });

    return res.json(expert);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Profile draft review ─────────────────────────────────────────────────────

async function approveProfileDraft(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: { profile_draft: true },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    const draft = expert.profile_draft;
    if (!draft) return res.status(404).json({ error: "No pending draft found" });

    // Merge draft fields onto live expert record
    const {
      bio, summary, position, session_format, address_street, address_city,
      address_postcode, address_country, languages, pending_languages, timezone, instagram,
      facebook, linkedin, expertise,
    } = draft;

    await prisma.$transaction([
      prisma.expert.update({
        where: { id: parseInt(id) },
        data: {
          bio, summary, position, session_format, address_street, address_city,
          address_postcode, address_country, languages, pending_languages, timezone, instagram,
          facebook, linkedin, expertise,
        },
      }),
      prisma.expertProfileDraft.delete({ where: { expert_id: parseInt(id) } }),
    ]);

    // Cascade session_format to all services when it is locked to a single mode.
    // BOTH means the expert controls each service individually — leave untouched.
    if (cascadesToServices(session_format)) {
      await prisma.service.updateMany({
        where: cascadeServiceWhere(parseInt(id)),
        data:  { format: session_format },
      });
    }

    await logAudit(req.user.id, "APPROVE_PROFILE_DRAFT", "EXPERT", parseInt(id));
    // Only sync to Webflow for APPROVED experts — drafts can exist on PENDING profiles
    if (expert.status === "APPROVED") {
      webflowService.syncExpert(parseInt(id))
        .then(() => webflowService.syncExpertServices(parseInt(id)))
        .catch(err => console.error("[Webflow] Sync after draft approve failed:", err.message));
    }
    return res.json({ message: "Draft approved and published" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function rejectProfileDraft(req, res) {
  const { id } = req.params;
  const { note } = req.body;
  try {
    const draft = await prisma.expertProfileDraft.findUnique({
      where: { expert_id: parseInt(id) },
    });
    if (!draft) return res.status(404).json({ error: "No pending draft found" });

    await prisma.expertProfileDraft.update({
      where: { expert_id: parseInt(id) },
      data: {
        status: "REJECTED",
        rejection_note: note || null,
        reviewed_at: new Date(),
      },
    });

    await logAudit(req.user.id, "REJECT_PROFILE_DRAFT", "EXPERT", parseInt(id), note);
    return res.json({ message: "Draft rejected" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Service review ───────────────────────────────────────────────────────────
// A brand-new service carries its own review_status directly (no live version
// to protect yet). Editing an already-APPROVED service instead stages the
// proposed content in a ServiceDraft row, leaving the live row — what parents
// and booking see — untouched until approved. Both endpoints below detect
// which case applies so the admin UI only ever needs one Approve/Reject action
// per service, regardless of which case it's showing.

async function approveService(req, res) {
  const { id } = req.params;
  try {
    const service = await prisma.service.findUnique({
      where: { id: parseInt(id) },
      include: { draft: true, expert: { select: { id: true, status: true, webflow_item_id: true } } },
    });
    if (!service) return res.status(404).json({ error: "Service not found" });

    let updated;
    if (service.draft) {
      const draft = service.draft;
      if (service.cluster === "EVENT") {
        const liveBookings = await prisma.booking.count({
          where: { service_id: service.id, status: { in: ["PENDING", "CONFIRMED", "PENDING_PAYMENT"] } },
        });
        const same = (a, b) => (a ?? null) === (b ?? null);
        const changesLocked =
          (draft.event_starts_at !== null && draft.event_starts_at.getTime() !== service.event_starts_at?.getTime()) ||
          (draft.format !== null && draft.format !== service.format) ||
          (draft.cluster !== null && draft.cluster !== service.cluster) ||
          !same(draft.event_venue_name ?? service.event_venue_name, service.event_venue_name) ||
          !same(draft.event_address ?? service.event_address, service.event_address) ||
          !same(draft.event_postcode ?? service.event_postcode, service.event_postcode) ||
          !same(draft.event_city ?? service.event_city, service.event_city);
        if (liveBookings > 0 && changesLocked) {
          return res.status(409).json({
            error: "This event has bookings since the change was proposed, and the proposal changes its date, format or venue. Reject it — the professional should cancel the event and create a new one.",
            code: "EVENT_HAS_BOOKINGS",
          });
        }
      }
      [updated] = await prisma.$transaction([
        prisma.service.update({
          where: { id: service.id },
          data: {
            title: draft.title ?? service.title,
            description: draft.description !== null ? draft.description : service.description,
            duration_minutes: draft.duration_minutes ?? service.duration_minutes,
            price: draft.price ?? service.price,
            format: draft.format !== null ? draft.format : service.format,
            cluster: draft.cluster !== null ? draft.cluster : service.cluster,
            home_visit_areas: draft.home_visit_areas,
            // Explicit-null check, not `??` — a draft legitimately proposes
            // clearing these (e.g. switching away from EVENT), and `??`
            // would wrongly fall back to the stale live value in that case.
            event_starts_at: draft.event_starts_at !== null ? draft.event_starts_at : service.event_starts_at,
            capacity: draft.capacity !== null ? draft.capacity : service.capacity,
            event_venue_name: draft.event_venue_name !== null ? draft.event_venue_name : service.event_venue_name,
            event_address: draft.event_address !== null ? draft.event_address : service.event_address,
            event_postcode: draft.event_postcode !== null ? draft.event_postcode : service.event_postcode,
            event_city: draft.event_city !== null ? draft.event_city : service.event_city,
            // The live link wins: it is edited directly now, so an older draft must
            // not overwrite it. A draft's link only fills a gap.
            video_link: service.video_link ?? draft.video_link,
            // null = the draft predates these fields → keep what's live.
            learning_points: draft.learning_points ?? service.learning_points,
            baby_welcome: draft.baby_welcome ?? service.baby_welcome,
            stroller_access: draft.stroller_access ?? service.stroller_access,
            // A draft only ever proposes video_link alongside other content —
            // if it actually changed what's live, the missing-link alert's
            // "already nagged" state must restart for the newly-live value.
            ...(service.video_link == null && draft.video_link != null && { video_link_alert_sent: false }),
          },
        }),
        prisma.serviceDraft.delete({ where: { service_id: service.id } }),
      ]);
      await logAudit(req.user.id, "APPROVE_SERVICE_DRAFT", "SERVICE", service.id);
    } else if (service.review_status === "PENDING_REVIEW") {
      updated = await prisma.service.update({
        where: { id: service.id },
        data: { review_status: "APPROVED", reviewed_at: new Date(), rejection_note: null },
      });
      await logAudit(req.user.id, "APPROVE_SERVICE", "SERVICE", service.id);
    } else {
      return res.status(404).json({ error: "Nothing pending review for this service." });
    }

    if (service.expert.status === "APPROVED" && service.expert.webflow_item_id && updated.is_active) {
      webflowService.syncService(service.id, service.expert.id, service.expert.webflow_item_id, undefined, { source: 'approval' })
        .catch(err => console.error("[Webflow] Sync after service approve failed:", err.message));
    }
    return res.json({ message: "Service approved" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function rejectService(req, res) {
  const { id } = req.params;
  const { note } = req.body;
  try {
    const service = await prisma.service.findUnique({
      where: { id: parseInt(id) },
      include: { draft: true },
    });
    if (!service) return res.status(404).json({ error: "Service not found" });

    if (service.draft) {
      await prisma.serviceDraft.update({
        where: { service_id: service.id },
        data: { status: "REJECTED", rejection_note: note || null, reviewed_at: new Date() },
      });
      await logAudit(req.user.id, "REJECT_SERVICE_DRAFT", "SERVICE", service.id, note);
    } else if (service.review_status === "PENDING_REVIEW") {
      await prisma.service.update({
        where: { id: service.id },
        data: { review_status: "REJECTED", rejection_note: note || null, reviewed_at: new Date() },
      });
      await logAudit(req.user.id, "REJECT_SERVICE", "SERVICE", service.id, note);
    } else {
      return res.status(404).json({ error: "Nothing pending review for this service." });
    }

    return res.json({ message: "Service rejected" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Bookings ─────────────────────────────────────────────────────────────────

async function listExpertBookings(req, res) {
  const { expertId } = req.query;
  if (!expertId) return res.status(400).json({ error: "expertId is required" });

  try {
    const bookings = await prisma.booking.findMany({
      where: {
        expert_id: parseInt(expertId),
        // Same filter as the tab's count badge (_count.bookings) — every real
        // booking, only unpaid checkout holds are hidden.
        status: { not: "PENDING_PAYMENT" },
      },
      orderBy: { scheduled_at: "desc" },
      take: 20,
      include: {
        parent: { select: { name: true, email: true } },
        service: { select: { title: true } },
      },
    });
    return res.json(bookings);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// Shared policy helper — mirrors the three-tier policy in booking.controller.js
function computeRefundPolicy(booking) {
  const total = parseFloat(booking.amount);
  const ref = booking.status === "CANCELLED" && booking.cancelled_at
    ? new Date(booking.cancelled_at)
    : new Date();
  const h = (new Date(booking.scheduled_at).getTime() - ref.getTime()) / 3_600_000;
  const isEvent = isEventService(booking.service);
  const policyPercent = refundTierPercent({ isEvent, format: booking.format, hoursUntil: h });
  const policyAmount  = parseFloat((total * policyPercent / 100).toFixed(2));
  const tier = refundTierLabel({ isEvent, format: booking.format, hoursUntil: h });
  return { policyPercent, policyAmount, tier, bookingTotal: total };
}

async function manualRefund(req, res) {
  const { id } = req.params;
  const { reason, amount, override_reason } = req.body;

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        expert: { select: { id: true, timezone: true, user: { select: { name: true, email: true, language: true } } } },
        parent: { select: { name: true, email: true, language: true, timezone: true } },
        service: { select: { title: true, cluster: true } },
      },
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!["CONFIRMED", "COMPLETED", "CANCELLED"].includes(booking.status)) {
      return res.status(400).json({
        error: `Booking cannot be refunded (status: ${booking.status})`,
      });
    }
    if (!booking.stripe_payment_intent_id) {
      return res.status(400).json({ error: "No payment found for this booking" });
    }

    // Validate optional partial amount
    const bookingTotal = parseFloat(booking.amount);
    const cur = booking.currency || "EUR";
    const isPartial = amount != null && amount !== "";
    const refundAmountValue = isPartial ? parseFloat(amount) : bookingTotal;

    if (isPartial) {
      if (isNaN(refundAmountValue) || refundAmountValue <= 0) {
        return res.status(400).json({ error: "Refund amount must be greater than 0" });
      }
      if (refundAmountValue > bookingTotal) {
        return res.status(400).json({
          error: `Refund amount (${cur} ${refundAmountValue.toFixed(2)}) cannot exceed the booking total (${cur} ${bookingTotal.toFixed(2)})`,
        });
      }
    }

    // ── Policy validation ──────────────────────────────────────────────────────
    // Require an explicit override_reason when the requested amount differs from
    // the policy-approved amount so that every deviation is audited.
    const { policyPercent, policyAmount, tier } = computeRefundPolicy(booking);
    const isOnPolicy = Math.abs(refundAmountValue - policyAmount) < 0.005;
    if (!isOnPolicy && !override_reason?.trim()) {
      return res.status(422).json({
        error: `The requested amount (${cur} ${refundAmountValue.toFixed(2)}) deviates from the cancellation policy (${tier} → ${cur} ${policyAmount.toFixed(2)}). Provide an override reason to proceed.`,
        requires_override: true,
        policy_amount:     policyAmount,
        policy_percent:    policyPercent,
        policy_tier:       tier,
        booking_total:     bookingTotal,
      });
    }

    let chargeId = booking.stripe_charge_id;
    if (!chargeId) {
      const pi = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
      chargeId = pi.latest_charge;
    }
    if (!chargeId) {
      return res.status(400).json({ error: "No payment was captured for this booking — it can be cancelled without a refund. Use the cancel action instead." });
    }

    let stripeRefund;
    try {
      stripeRefund = await stripe.refunds.create({
        charge:                 chargeId,
        ...(isPartial ? { amount: Math.round(refundAmountValue * 100) } : {}),
        refund_application_fee: true,
        reverse_transfer:       booking.transfer_status !== 'completed',
      });
    } catch (stripeErr) {
      const code = stripeErr?.code;
      if (code === "charge_already_refunded") {
        return res.status(400).json({ error: "This charge has already been fully refunded." });
      }
      if (code === "charge_disputed") {
        return res.status(400).json({ error: "This charge is under dispute and cannot be refunded." });
      }
      if (code === "insufficient_funds") {
        // Expert's connected account has no funds — retry without reversing the
        // transfer so the platform absorbs the refund cost (same fallback used by
        // the booking cancellation path).
        try {
          stripeRefund = await stripe.refunds.create({
            charge: chargeId,
            ...(isPartial ? { amount: Math.round(refundAmountValue * 100) } : {}),
            refund_application_fee: true,
          });
          // Flag for audit so admin knows the platform absorbed this cost.
          const { sendAdminPayoutAlert } = require('../utils/email');
          sendAdminPayoutAlert({
            subject: `Admin refund platform-funded — Booking #${id}`,
            body:    `A manual refund of ${cur} ${refundAmountValue.toFixed(2)} for booking #${id} could not reverse the expert's transfer (insufficient funds). The platform has absorbed the cost. Please reconcile the expert's Stripe balance.`,
            bookingId: parseInt(id),
          }).catch((e) => console.error('[Email] Admin payout alert failed:', e.message));
        } catch (retryErr) {
          return res.status(400).json({ error: retryErr.message || "Stripe refund failed." });
        }
      }
      // Pre-Connect / legacy charges have no transfer and no application fee.
      // Fall back to a bare refund so the customer still gets their money back.
      const isLegacyChargeError =
        stripeErr?.message?.includes("does not have an associated transfer") ||
        stripeErr?.message?.includes("refund_application_fee");
      if (isLegacyChargeError) {
        try {
          stripeRefund = await stripe.refunds.create({
            charge: chargeId,
            ...(isPartial ? { amount: Math.round(refundAmountValue * 100) } : {}),
          });
        } catch (retryErr) {
          return res.status(400).json({ error: retryErr.message || "Stripe refund failed." });
        }
      } else {
        return res.status(400).json({ error: stripeErr.message || "Stripe refund failed." });
      }
    }

    // CANCELLED bookings stay CANCELLED (session already cancelled, refund is supplementary).
    // For CONFIRMED/COMPLETED: partial keeps CONFIRMED, full refund marks REFUNDED.
    const newStatus = booking.status === "CANCELLED"
      ? "CANCELLED"
      : isPartial ? "CONFIRMED" : "REFUNDED";
    const newCancellationReason = (isPartial || booking.status === "CANCELLED")
      ? undefined
      : (reason || "Admin manual refund");
    const newCancelledAt = (isPartial || booking.status === "CANCELLED") ? undefined : new Date();

    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status:              newStatus,
        cancellation_reason: newCancellationReason,
        cancelled_at:        newCancelledAt,
        transfer_status:     "skipped",
        stripe_refund_id:    stripeRefund.id,
        refund_status:       stripeRefund.status,
        refund_amount:       refundAmountValue,
        refunded_at:         new Date(),
      },
    });

    const overrideSuffix = override_reason?.trim() ? ` [POLICY OVERRIDE: ${override_reason.trim()}]` : "";
    // Self-contained note — the refund log falls back to this text if the
    // booking row is later deleted, so record amount, currency and parent here.
    const auditNote = isPartial
      ? `Partial refund of ${cur} ${refundAmountValue.toFixed(2)} of ${cur} ${bookingTotal.toFixed(2)} · Parent: ${booking.parent?.name || "—"}${reason ? ` — ${reason}` : ""}${overrideSuffix}`
      : `Full refund of ${cur} ${bookingTotal.toFixed(2)} · Parent: ${booking.parent?.name || "—"} — ${reason || "Admin manual refund"}${overrideSuffix}`;

    await logAudit(req.user.id, "MANUAL_REFUND", "BOOKING", booking.id, auditNote);
    await logAudit(req.user.id, "REFUND_ISSUED", "PARENT", booking.parent_id, `Booking #${booking.id} · ${auditNote}`);

    // Fire-and-forget email notifications
    try {
      await sendRefundNotificationToParent({
        to:            booking.parent.email,
        parentName:    booking.parent.name,
        expertName:    booking.expert?.user?.name || "your specialist",
        serviceTitle:  booking.service?.title || "the session",
        scheduledAt:   booking.scheduled_at,
        refundAmount:  refundAmountValue,
        currency:      booking.currency || 'EUR',
        isPartial,
        reason:        [reason?.trim(), override_reason?.trim()].filter(Boolean).join(' — ') || undefined,
        bookingId:     booking.id,
        timezone:      booking.parent?.timezone || booking.expert?.timezone,
        language:      booking.parent?.language,
      });
    } catch (emailErr) {
      console.error("[ADMIN] Failed to send refund email to parent:", emailErr.message);
    }

    try {
      await sendRefundNotificationToExpert({
        to:           booking.expert?.user?.email,
        expertName:   booking.expert?.user?.name || "Specialist",
        parentName:   booking.parent.name,
        serviceTitle: booking.service?.title || "the session",
        scheduledAt:  booking.scheduled_at,
        refundAmount: refundAmountValue,
        currency:     booking.currency || 'EUR',
        isPartial,
        bookingId:    booking.id,
        timezone:     booking.expert?.timezone,
        language:     booking.expert?.user?.language,
      });
    } catch (emailErr) {
      console.error("[ADMIN] Failed to send refund email to expert:", emailErr.message);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error("[ADMIN] Manual refund error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Platform-wide booking list ───────────────────────────────────────────────

async function listAllBookings(req, res) {
  const { search, status, disputed, from, to, page = 1, limit = 25 } = req.query;

  try {
    const where = {};

    // Status filter — "UPCOMING" is a virtual status meaning CONFIRMED + future
    if (status && status !== "ALL") {
      if (status === "UPCOMING") {
        where.status = "CONFIRMED";
        where.scheduled_at = { gt: new Date() };
      } else {
        where.status = status;
      }
    }

    if (disputed === "true") {
      where.is_disputed = true;
    }

    // Date range (applied to scheduled_at; merges with UPCOMING filter if both set)
    if (from || to) {
      where.scheduled_at = {
        ...where.scheduled_at,
        ...(from ? { gte: new Date(from) } : {}),
        ...(to   ? { lte: new Date(to)   } : {}),
      };
    }

    // Search by booking ID, parent name, or specialist name
    if (search && search.trim()) {
      const term    = search.trim();
      const termInt = parseInt(term);
      const orClauses = [
        { parent: { name: { contains: term, mode: "insensitive" } } },
        { expert: { user: { name: { contains: term, mode: "insensitive" } } } },
      ];
      if (!isNaN(termInt)) orClauses.push({ id: termInt });
      where.OR = orClauses;
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const take = parseInt(limit);

    // filterWhere: search + date only (no status), for accurate per-status counts
    const filterWhere = {};
    if (from || to) {
      filterWhere.scheduled_at = {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to   ? { lte: new Date(to)   } : {}),
      };
    }
    if (search && search.trim()) {
      const term    = search.trim();
      const termInt = parseInt(term);
      const orClauses = [
        { parent: { name: { contains: term, mode: "insensitive" } } },
        { expert: { user: { name: { contains: term, mode: "insensitive" } } } },
      ];
      if (!isNaN(termInt)) orClauses.push({ id: termInt });
      filterWhere.OR = orClauses;
    }

    const now = new Date();

    const [
      bookings, total,
      cAll, cUpcoming, cConfirmed, cCompleted, cPendingPayment, cCancelled, cRefunded, cDisputed,
    ] = await Promise.all([
      prisma.booking.findMany({
        where,
        omit:    { expert_note: true },
        orderBy: { scheduled_at: "desc" },
        skip,
        take,
        include: {
          parent:  { select: { id: true, name: true, email: true } },
          expert:  { select: { id: true, timezone: true, user: { select: { name: true, email: true } } } },
          service: { select: { title: true, cluster: true } },
        },
      }),
      prisma.booking.count({ where }),
      prisma.booking.count({ where: filterWhere }),
      prisma.booking.count({ where: { ...filterWhere, status: "CONFIRMED", scheduled_at: { ...filterWhere.scheduled_at, gt: now } } }),
      prisma.booking.count({ where: { ...filterWhere, status: "CONFIRMED" } }),
      prisma.booking.count({ where: { ...filterWhere, status: "COMPLETED" } }),
      prisma.booking.count({ where: { ...filterWhere, status: "PENDING_PAYMENT" } }),
      prisma.booking.count({ where: { ...filterWhere, status: "CANCELLED" } }),
      prisma.booking.count({ where: { ...filterWhere, status: "REFUNDED" } }),
      prisma.booking.count({ where: { ...filterWhere, is_disputed: true } }),
    ]);

    return res.json({
      bookings, total, page: parseInt(page), limit: take,
      counts: {
        ALL: cAll,
        UPCOMING: cUpcoming,
        CONFIRMED: cConfirmed,
        COMPLETED: cCompleted,
        PENDING_PAYMENT: cPendingPayment,
        CANCELLED: cCancelled,
        REFUNDED: cRefunded,
        DISPUTED: cDisputed,
      },
    });
  } catch (err) {
    console.error("[ADMIN] listAllBookings error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function getBookingDetail(req, res) {
  const { id } = req.params;
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        parent:  {
          select: { id: true, name: true, email: true, phone: true },
        },
        expert:  {
          select: {
            id:               true,
            timezone:         true,
            user:             { select: { name: true, email: true, phone: true } },
            stripe_account_id: true,
          },
        },
        service: { select: { title: true, cluster: true, price: true, duration_minutes: true } },
        late_notifications: {
          orderBy: { fired_at: 'desc' },
          select: {
            id:            true,
            delay_minutes: true,
            note:          true,
            fired_at:      true,
            email_status:  true,
            sms_status:    true,
            email_error:   true,
            sms_error:     true,
          },
        },
        // Audit trail: which Privacy Policy version was displayed/linked to the
        // parent at the moment of this booking (notice-only, not "accepted").
        // Billing fields are the per-booking snapshot (spec v1.7 §8) — never
        // read live from the parent's profile.
        consent: {
          select: {
            privacy_policy_version_displayed: true,
            billing_invoice_holder: true, billing_address: true, billing_postcode: true,
            billing_town: true, billing_province: true, billing_country: true,
            billing_fiscal_code: true, billing_no_fiscal_code: true,
          },
        },
      },
    });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    delete booking.expert_note;
    return res.json(booking);
  } catch (err) {
    console.error("[ADMIN] getBookingDetail error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function adminCancelBooking(req, res) {
  const { id }     = req.params;
  const { reason } = req.body;

  if (!reason || !reason.trim()) {
    return res.status(400).json({ error: "reason is required" });
  }

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: parseInt(id) },
      include: {
        parent:  { select: { name: true, email: true, language: true, timezone: true } },
        expert:  { select: { timezone: true, user: { select: { name: true, email: true, language: true } } } },
        service: { select: { title: true, cluster: true } },
      },
    });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    if (!["CONFIRMED", "PENDING_PAYMENT"].includes(booking.status)) {
      return res.status(400).json({
        error: `Cannot cancel a booking with status: ${booking.status}`,
      });
    }

    if (booking.status === "CONFIRMED" && booking.stripe_payment_intent_id) {
      // Platform-initiated cancellation — treated as a parent cancellation
      // occurring at the moment of closure: standard timing tiers apply
      // (same as cancelBooking / suspendParent), not a hardcoded full refund.
      const cancelledAt = new Date();
      const amount = parseFloat(booking.amount);
      const transferDone = booking.transfer_status === "completed";
      const hoursUntilSession = (booking.scheduled_at.getTime() - cancelledAt.getTime()) / (1000 * 60 * 60);
      const tierAtCancellation = refundTierPercent({ isEvent: isEventService(booking.service), format: booking.format, hoursUntil: hoursUntilSession });
      const refundPercent = Math.min(tierAtCancellation, booking.min_refund_percent);
      // Set by every branch where the refund email below does NOT go out, so the
      // parent still hears about the cancellation (and the calendar event is removed).
      let parentCancelOutcome = null;

      if (transferDone) {
        // Funds already with expert — cancel but do NOT auto-refund; flag for manual review.
        await prisma.booking.update({
          where: { id: booking.id },
          data: {
            status:              "CANCELLED",
            cancellation_reason: reason.trim(),
            cancelled_at:        cancelledAt,
            internal_admin_note: "Admin cancelled after payout completed. Manual refund decision required — expert may be owed compensation.",
          },
        });
        parentCancelOutcome = "review";
      } else if (refundPercent > 0) {
        let chargeId = booking.stripe_charge_id;
        if (!chargeId) {
          const pi = await stripe.paymentIntents.retrieve(booking.stripe_payment_intent_id);
          chargeId = pi.latest_charge;
        }
        if (chargeId) {
          const refundAmountPence = Math.round((amount * 100 * refundPercent) / 100);
          try {
            const { refund: stripeRefund, platformFunded } = await createRefundWithFallback({
              bookingId:       booking.id,
              chargeId,
              amountPence:     refundAmountPence,
              idempotencyKey:  `booking-${booking.id}-admin-cancel-${refundPercent}pct`,
              shouldReverseTransfer: true,
            });

            const refundedAmount = refundAmountPence / 100;
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                status:              "REFUNDED",
                cancellation_reason: reason.trim(),
                cancelled_at:        cancelledAt,
                transfer_status:     "skipped",
                stripe_refund_id:    stripeRefund.id,
                refund_status:       stripeRefund.status,
                refund_amount:       refundedAmount,
                refunded_at:         new Date(),
                ...(platformFunded
                  ? { internal_admin_note: `Platform-funded refund (${refundPercent}%): expert transfer reversal failed — expert balance recovery required.` }
                  : {}),
              },
            });

            const isPartial = refundPercent < 100;

            // Fire-and-forget email notifications
            try {
              await sendRefundNotificationToParent({
                to:           booking.parent.email,
                parentName:   booking.parent.name,
                expertName:   booking.expert?.user?.name || "your specialist",
                serviceTitle: booking.service?.title || "the session",
                scheduledAt:  booking.scheduled_at,
                refundAmount: refundedAmount,
                currency:     booking.currency || 'EUR',
                isPartial,
                reason:       reason.trim(),
                bookingId:    booking.id,
                timezone:     booking.parent?.timezone || booking.expert?.timezone,
                language:     booking.parent?.language,
                cancelsBooking: true, // this is the admin-cancel path — also removes the calendar event
              });
            } catch (emailErr) {
              console.error("[ADMIN] Failed to send refund email to parent:", emailErr.message);
            }
          } catch (stripeErr) {
            if (stripeErr?.code === "charge_already_refunded") {
              await prisma.booking.update({
                where: { id: booking.id },
                data: {
                  status:              "REFUNDED",
                  cancellation_reason: reason.trim(),
                  cancelled_at:        cancelledAt,
                  transfer_status:     "skipped",
                },
              });
              parentCancelOutcome = "issued";
            } else {
              await prisma.booking.update({
                where: { id: booking.id },
                data: {
                  status:              "CANCELLED",
                  cancellation_reason: reason.trim(),
                  cancelled_at:        cancelledAt,
                  transfer_status:     "skipped",
                  internal_admin_note: `Refund failed during admin cancellation: ${stripeErr.message}. Manual refund required.`,
                },
              });
              console.error(`[adminCancelBooking] Stripe refund failed for booking ${booking.id}:`, stripeErr.message);
              parentCancelOutcome = "review";
            }
          }
        } else {
          // No charge on record — just cancel, no refund possible.
          await prisma.booking.update({
            where: { id: booking.id },
            data: {
              status:              "CANCELLED",
              cancellation_reason: reason.trim(),
              cancelled_at:        cancelledAt,
              transfer_status:     "skipped",
            },
          });
          parentCancelOutcome = "none";
        }
      } else {
        // 0% tier (cancelled <12h before session) — legitimately no refund.
        await prisma.booking.update({
          where: { id: booking.id },
          data: {
            status:              "CANCELLED",
            cancellation_reason: reason.trim(),
            cancelled_at:        cancelledAt,
            transfer_status:     "skipped",
          },
        });
        parentCancelOutcome = "none";
      }

      if (parentCancelOutcome) {
        sendPlatformCancellationEmailToParent({
          to:               booking.parent.email,
          parentName:       booking.parent.name,
          expertName:       booking.expert?.user?.name || "your specialist",
          serviceTitle:     booking.service?.title || "the session",
          scheduledAt:      booking.scheduled_at,
          bookingId:        booking.id,
          timezone:         booking.parent?.timezone || booking.expert?.timezone,
          language:         booking.parent?.language,
          refundOutcome:    parentCancelOutcome,
          isEvent:          isEventService(booking.service),
          cancellationType: "admin_cancelled",
          adminReason:      reason.trim(),
        }).catch((e) =>
          console.error("[ADMIN] Failed to send cancellation email to parent:", e.message)
        );
      }

      // Notify the expert that Sage Nest cancelled this booking — sent
      // regardless of refund outcome, same as the parent-suspension flow.
      if (booking.expert?.user?.email) {
        const expertLanguage = booking.expert?.user?.language || "en";
        getLegalDocLinks(expertLanguage).then(({ policyUrl }) => {
          sendPlatformCancellationEmailToExpert({
            to:           booking.expert.user.email,
            expertName:   booking.expert.user.name,
            parentName:   booking.parent.name,
            serviceTitle: booking.service?.title || "the session",
            scheduledAt:  booking.scheduled_at,
            bookingId:    booking.id,
            timezone:     booking.expert?.timezone,
            language:     expertLanguage,
            policyUrl,
            cancellationType: "admin_cancelled",
            adminReason:  reason.trim(),
          });
        }).catch((e) =>
          console.error("[ADMIN] Failed to send cancellation email to expert:", e.message)
        );
      }
    } else {
      // PENDING_PAYMENT — cancel the PaymentIntent if it exists (no refund email needed)
      if (booking.stripe_payment_intent_id) {
        try {
          await stripe.paymentIntents.cancel(booking.stripe_payment_intent_id);
        } catch (_) { /* may already be expired */ }
      }
      await prisma.booking.update({
        where: { id: booking.id },
        data: {
          status:              "CANCELLED",
          cancellation_reason: reason.trim(),
          cancelled_at:        new Date(),
          transfer_status:     "skipped",
        },
      });

      // A free CONFIRMED booking lands here too (no payment intent). Its parent and
      // expert both have a calendar event, so both still need the cancellation.
      // PENDING_PAYMENT never reached the calendar and needs no email.
      if (booking.status === "CONFIRMED") {
        sendPlatformCancellationEmailToParent({
          to:               booking.parent.email,
          parentName:       booking.parent.name,
          expertName:       booking.expert?.user?.name || "your specialist",
          serviceTitle:     booking.service?.title || "the session",
          scheduledAt:      booking.scheduled_at,
          bookingId:        booking.id,
          timezone:         booking.parent?.timezone || booking.expert?.timezone,
          language:         booking.parent?.language,
          refundOutcome:    "free",
          isEvent:          isEventService(booking.service),
          cancellationType: "admin_cancelled",
          adminReason:      reason.trim(),
        }).catch((e) =>
          console.error("[ADMIN] Failed to send cancellation email to parent:", e.message)
        );
        if (booking.expert?.user?.email) {
          const expertLanguage = booking.expert.user.language || "en";
          getLegalDocLinks(expertLanguage).then(({ policyUrl }) =>
            sendPlatformCancellationEmailToExpert({
              to:           booking.expert.user.email,
              expertName:   booking.expert.user.name,
              parentName:   booking.parent.name,
              serviceTitle: booking.service?.title || "the session",
              scheduledAt:  booking.scheduled_at,
              bookingId:    booking.id,
              timezone:     booking.expert?.timezone,
              language:     expertLanguage,
              policyUrl,
              cancellationType: "admin_cancelled",
              adminReason:  reason.trim(),
            })
          ).catch((e) =>
            console.error("[ADMIN] Failed to send cancellation email to expert:", e.message)
          );
        }
      }
    }

    await logAudit(req.user.id, "CANCEL_BOOKING", "BOOKING", booking.id, reason.trim());
    await logAudit(req.user.id, "BOOKING_CANCELLED", "PARENT", booking.parent_id, `Booking #${booking.id} cancelled by admin — ${reason.trim()}`);
    return res.json({ success: true });
  } catch (err) {
    console.error("[ADMIN] adminCancelBooking error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function markBookingDisputed(req, res) {
  const { id }                   = req.params;
  const { reason, disputed = true } = req.body;
  const isDisputing = disputed !== false && disputed !== "false";

  try {
    const booking = await prisma.booking.findUnique({ where: { id: parseInt(id) } });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        is_disputed:   isDisputing,
        disputed_at:   isDisputing ? new Date() : null,
        dispute_reason: isDisputing ? (reason?.trim() || null) : null,
      },
    });

    await logAudit(
      req.user.id,
      isDisputing ? "MARK_DISPUTED" : "RESOLVE_DISPUTE",
      "BOOKING",
      booking.id,
      reason?.trim() || null
    );

    return res.json({ success: true });
  } catch (err) {
    console.error("[ADMIN] markBookingDisputed error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function updateBookingNote(req, res) {
  const { id }   = req.params;
  const { note } = req.body;

  try {
    const booking = await prisma.booking.findUnique({ where: { id: parseInt(id) } });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    await prisma.booking.update({
      where: { id: booking.id },
      data: { internal_admin_note: note?.trim() || null },
    });

    await logAudit(
      req.user.id,
      "UPDATE_NOTE",
      "BOOKING",
      booking.id,
      note?.trim() ? "Note updated" : "Note cleared"
    );

    return res.json({ success: true });
  } catch (err) {
    console.error("[ADMIN] updateBookingNote error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Legal documents ──────────────────────────────────────────────────────────

const LEGAL_DOC_TYPES = [
  "PRIVACY_POLICY", "TERMS_CONDITIONS", "CANCELLATION_POLICY",
  "EXPERT_TERMS_CONDITIONS", "EXPERT_PRIVACY_NOTICE", "EVENT_TERMS",
];

// Cancellation Policy has no standalone acceptance ledger — it's covered by the
// same checkbox as the current T&C at booking checkout — so its acceptance count
// is always reported as empty rather than querying a table that doesn't track it.
async function acceptanceCountsFor(type) {
  if (type === "PRIVACY_POLICY") {
    return prisma.privacyPolicyAcceptance.groupBy({ by: ["version", "language"], _count: { version: true } });
  }
  if (type === "TERMS_CONDITIONS") {
    return prisma.tcAcceptance.groupBy({ by: ["version", "language"], _count: { version: true } });
  }
  if (type === "EVENT_TERMS") {
    // Same semantics as the Consumer T&C ledger — one acceptance per user per
    // version (first language kept) — derived from the per-booking consent
    // snapshots rather than a separate table.
    const rows = await prisma.bookingConsent.findMany({
      where: { event_terms_version: { not: null } },
      distinct: ["user_id", "event_terms_version"],
      orderBy: { created_at: "asc" },
      select: { event_terms_version: true, language: true },
    });
    const grouped = {};
    for (const r of rows) {
      const key = `${r.event_terms_version}|${r.language}`;
      grouped[key] ??= { version: r.event_terms_version, language: r.language, _count: { version: 0 } };
      grouped[key]._count.version += 1;
    }
    return Object.values(grouped);
  }
  return [];
}

function toCountMap(counts) {
  const byVersion = {};
  for (const c of counts) {
    byVersion[c.version] ??= { total: 0, by_language: {} };
    byVersion[c.version].total += c._count.version;
    byVersion[c.version].by_language[c.language] = c._count.version;
  }
  return byVersion;
}

const enrichDocs = (docs, countMap) => docs.map((d) => ({
  ...d,
  accepted_count: countMap[d.version]?.total ?? 0,
  accepted_count_by_language: countMap[d.version]?.by_language ?? {},
}));

async function getLegalDocuments(req, res) {
  try {
    const [ppDocs, tcDocs, cpDocs, etDocs, epDocs, evDocs, ppCounts, tcCounts, evCounts] = await Promise.all([
      prisma.legalDocument.findMany({ where: { type: "PRIVACY_POLICY" },     orderBy: { effective_from: "desc" } }),
      prisma.legalDocument.findMany({ where: { type: "TERMS_CONDITIONS" },   orderBy: { effective_from: "desc" } }),
      prisma.legalDocument.findMany({ where: { type: "CANCELLATION_POLICY" }, orderBy: { effective_from: "desc" } }),
      prisma.legalDocument.findMany({ where: { type: "EXPERT_TERMS_CONDITIONS" }, orderBy: { effective_from: "desc" } }),
      prisma.legalDocument.findMany({ where: { type: "EXPERT_PRIVACY_NOTICE" },   orderBy: { effective_from: "desc" } }),
      prisma.legalDocument.findMany({ where: { type: "EVENT_TERMS" },           orderBy: { effective_from: "desc" } }),
      acceptanceCountsFor("PRIVACY_POLICY"),
      acceptanceCountsFor("TERMS_CONDITIONS"),
      acceptanceCountsFor("EVENT_TERMS"),
    ]);

    return res.json({
      privacy_policy:           enrichDocs(ppDocs, toCountMap(ppCounts)),
      terms_conditions:         enrichDocs(tcDocs, toCountMap(tcCounts)),
      cancellation_policy:      enrichDocs(cpDocs, {}),
      event_terms:              enrichDocs(evDocs, toCountMap(evCounts)),
      // No acceptance ledger for expert documents — account creation date is
      // the record of when an expert agreed to these, per product decision.
      expert_terms_conditions:  enrichDocs(etDocs, {}),
      expert_privacy_notice:    enrichDocs(epDocs, {}),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function bumpLegalDocument(req, res) {
  const { type, version } = req.body;

  if (!LEGAL_DOC_TYPES.includes(type)) {
    return res
      .status(400)
      .json({ error: `type must be one of ${LEGAL_DOC_TYPES.join(", ")}` });
  }
  if (!version || typeof version !== "string" || !version.trim()) {
    return res.status(400).json({ error: "version is required" });
  }

  // A published version is a complete EN+IT pair — both PDFs are required so
  // a version never goes live with only one language available.
  const enFile = req.files?.document_en?.[0];
  const itFile = req.files?.document_it?.[0];
  if (!enFile || !itFile) {
    return res
      .status(400)
      .json({ error: "Both the English and Italian PDF are required to publish a version." });
  }

  let newFileUrlEn = null;
  let newFileUrlIt = null;
  try {
    const existing = await prisma.legalDocument.findUnique({
      where: { type_version: { type, version: version.trim() } },
    });
    if (existing) {
      return res
        .status(409)
        .json({ error: `Version ${version} already exists for ${type}` });
    }

    [newFileUrlEn, newFileUrlIt] = await Promise.all([
      uploadFile(enFile.buffer, req.user.id, enFile.originalname, 'legal-documents'),
      uploadFile(itFile.buffer, req.user.id, itFile.originalname, 'legal-documents'),
    ]);

    const created = await prisma.legalDocument.create({
      data: {
        type,
        version: version.trim(),
        file_url_en: newFileUrlEn,
        file_url_it: newFileUrlIt,
        created_by: req.user.id,
      },
    });

    console.log(
      `[ADMIN] Legal document bumped: ${type} → v${version} by admin ${req.user?.id}`
    );

    // Non-blocking notice to affected users — never a forced re-acceptance.
    // Sent in each user's own profile language, linking to the matching PDF.
    if (type === "PRIVACY_POLICY" || type === "TERMS_CONDITIONS") {
      prisma.user.findMany({
        where: { notify_platform_updates: true, is_verified: true, account_deleted: false },
        select: { email: true, name: true, language: true },
      }).then((users) => Promise.allSettled(users.map((u) => sendLegalDocumentUpdatedEmail({
        to: u.email,
        name: u.name,
        docType: type,
        effectiveDate: created.effective_from,
        docUrl: u.language === "it" ? newFileUrlIt : newFileUrlEn,
        language: u.language,
      })))).catch((err) => console.error('[Email] Legal document update notice failed:', err.message));
    }

    // Return the full enriched history for this type so the frontend can
    // update its list state without a second round-trip.
    const [allDocs, acceptanceCounts] = await Promise.all([
      prisma.legalDocument.findMany({ where: { type }, orderBy: { effective_from: "desc" } }),
      acceptanceCountsFor(type),
    ]);
    return res.status(201).json(enrichDocs(allDocs, toCountMap(acceptanceCounts)));
  } catch (err) {
    await Promise.all([deleteFile(newFileUrlEn), deleteFile(newFileUrlIt)]);
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Audit log ────────────────────────────────────────────────────────────────

async function getAuditLog(req, res) {
  const { entityId, entityType } = req.query;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = 20;
  const skip = (page - 1) * limit;

  if (!entityId) return res.status(400).json({ error: "entityId is required" });

  const where = { entity_id: parseInt(entityId) };
  if (entityType) where.entity_type = entityType;

  try {
    const [total, logs] = await Promise.all([
      prisma.adminAuditLog.count({ where }),
      prisma.adminAuditLog.findMany({
        where,
        orderBy: { created_at: "desc" },
        skip,
        take: limit,
      }),
    ]);

    // Attach admin names via a second query (no FK relation — intentional)
    const adminIds = [...new Set(logs.map((l) => l.admin_id))];
    const admins = adminIds.length
      ? await prisma.user.findMany({
          where: { id: { in: adminIds } },
          select: { id: true, name: true },
        })
      : [];
    const adminMap = Object.fromEntries(admins.map((a) => [a.id, a.name]));

    const enriched = logs.map((l) => ({
      ...l,
      admin_name: adminMap[l.admin_id] || "Unknown",
    }));

    return res.json({
      data: enriched,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── GDPR deletion ────────────────────────────────────────────────────────────
// Admin-triggered erasure per GDPR Art. 17.
// Personal data wiped immediately. Booking records retained in anonymised form
// under Art. 17(3)(b) (accounting / legal obligation exemption).

async function gdprDeleteExpert(req, res) {
  const { id } = req.params;
  const { confirm_email } = req.body;

  if (!confirm_email || !confirm_email.trim()) {
    return res.status(400).json({ error: "confirm_email is required." });
  }

  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      include: {
        user: true,
        qualifications: true,
        certifications: true,
        insurance: true,
        business_info: true,
        bookings: {
          where: {
            status: { in: ["PENDING_PAYMENT", "CONFIRMED"] },
            scheduled_at: { gt: new Date() },
          },
        },
      },
    });

    if (!expert) return res.status(404).json({ error: "Expert not found" });

    if (expert.user.account_deleted) {
      return res
        .status(400)
        .json({ error: "This account has already been deleted." });
    }

    // Admin must type the expert's exact email to confirm they have the right account
    if (
      confirm_email.trim().toLowerCase() !== expert.user.email.toLowerCase()
    ) {
      return res.status(400).json({
        error: "Email confirmation does not match this expert's account.",
      });
    }

    // Hard block: pending payouts must clear before the account can be erased.
    // Deleting an account with a pending payout would cause the expert to lose
    // earned income with no recourse.
    const upcomingBookingCount = await prisma.booking.count({
      where: {
        expert_id: expert.id,
        status: { in: ["CONFIRMED", "PENDING_PAYMENT"] },
        scheduled_at: { gt: new Date() },
      },
    });
    if (upcomingBookingCount > 0) {
      return res.status(409).json({
        error: `This account cannot be deleted. The expert has ${upcomingBookingCount} upcoming booking${upcomingBookingCount !== 1 ? "s" : ""} that must be cancelled first.`,
        code: "UPCOMING_BOOKINGS",
        upcoming_booking_count: upcomingBookingCount,
      });
    }

    const pendingPayoutCount = await prisma.booking.count({
      where: { expert_id: expert.id, transfer_status: "pending" },
    });
    if (pendingPayoutCount > 0) {
      return res.status(409).json({
        error: `This account cannot be deleted until all pending payouts have cleared. ${pendingPayoutCount} payout${pendingPayoutCount !== 1 ? "s are" : " is"} still pending.`,
        code: "PENDING_PAYOUTS",
      });
    }

    const openTxCount = await prisma.booking.count({
      where: { expert_id: expert.id, OR: [{ refund_status: "pending" }, { is_disputed: true }] },
    });
    if (openTxCount > 0) {
      return res.status(409).json({
        error: `This account cannot be deleted until all pending refunds and open disputes are resolved. ${openTxCount} unresolved transaction${openTxCount !== 1 ? "s" : ""} found.`,
        code: "PENDING_TRANSACTIONS",
      });
    }

    // ── 1. Cancel future bookings and refund where payment was captured ────────
    for (const booking of expert.bookings) {
      try {
        if (
          booking.status === "CONFIRMED" &&
          booking.stripe_payment_intent_id
        ) {
          let chargeId = booking.stripe_charge_id;
          if (!chargeId) {
            const pi = await stripe.paymentIntents.retrieve(
              booking.stripe_payment_intent_id
            );
            chargeId = pi.latest_charge;
          }
          if (chargeId) {
            // Destination Charges: refund must originate from the expert's
            // connected account via reverse_transfer, not from Sage Nest's
            // platform balance. refund_application_fee returns our platform fee.
            await stripe.refunds.create({
              charge:                 chargeId,
              refund_application_fee: true,
              reverse_transfer:       booking.transfer_status !== 'completed',
            });
          }
          await prisma.booking.update({
            where: { id: booking.id },
            data: {
              status: "REFUNDED",
              cancellation_reason: "Specialist account deleted (GDPR)",
              cancelled_at: new Date(),
              transfer_status: "skipped",
            },
          });
        } else if (booking.status === "PENDING_PAYMENT") {
          // No charge yet — cancel the PaymentIntent if present
          if (booking.stripe_payment_intent_id) {
            try {
              await stripe.paymentIntents.cancel(
                booking.stripe_payment_intent_id
              );
            } catch (_) {
              /* may already be expired — safe to ignore */
            }
          }
          await prisma.booking.update({
            where: { id: booking.id },
            data: {
              status: "CANCELLED",
              cancellation_reason: "Specialist account deleted (GDPR)",
              cancelled_at: new Date(),
            },
          });
        }
      } catch (refundErr) {
        // Log but never abort the deletion — GDPR obligation > refund convenience
        console.error(
          `[GDPR] Failed to process booking ${booking.id}:`,
          refundErr.message
        );
      }
    }

    // ── 2. Skip any pending transfers for this expert (can't pay deleted account) ─
    await prisma.booking.updateMany({
      where: { expert_id: expert.id, transfer_status: "pending" },
      data: { transfer_status: "skipped" },
    });

    // Stop new bookings. Services are kept so their past bookings survive.
    await prisma.service.updateMany({ where: { expert_id: expert.id }, data: { is_active: false } });

    // ── 3. Delete uploaded files ───────────────────────────────────────────────
    const filesToDelete = [
      expert.profile_image,
      ...expert.qualifications.map((q) => q.document_url),
      ...expert.certifications.map((c) => c.document_url),
      ...(expert.insurance ? [expert.insurance.document_url] : []),
    ].filter(Boolean);

    for (const fileUrl of filesToDelete) {
      await deleteFile(fileUrl);
    }

    // ── 4. Partial-anonymise BusinessInfo ─────────────────────────────────────
    // DAC7 (EU Directive 2021/514) requires platforms to retain seller identity
    // and financial data for a minimum of 5 years for tax reporting purposes.
    // GDPR Art. 17(3)(b) exempts this data from the right to erasure.
    // Retained: legal_name, tin, iban, entity_type, date_of_birth, address fields,
    //           vat_number, company_reg_number.
    // Erased:   business_email, website, municipality, business_address (no DAC7 value).
    if (expert.business_info) {
      await prisma.businessInfo.update({
        where: { expert_id: expert.id },
        data: {
          business_email:   null,
          website:          null,
          municipality:     null,
          business_address: null,
        },
      });
    }

    // ── 5. Anonymise Expert record ─────────────────────────────────────────────
    await prisma.expert.update({
      where: { id: expert.id },
      data: {
        bio: null,
        profile_image: null,
        expertise: null,
        stripe_account_id: null,
        stripe_onboarding_complete: false,
        status: "SUSPENDED",
        is_published: false,
        summary: null,
        position: null,
        session_format: null,
        address_street: null,
        address_city: null,
        address_postcode: null,
        address_country: null,
        languages: [],
        instagram: null,
        facebook: null,
        linkedin: null,
        change_request_note: null,
        change_requested_at: null,
      },
    });

    // ── 6. Anonymise User record ───────────────────────────────────────────────
    // name is intentionally kept — DAC7 requires the seller's name to remain
    // identifiable for tax authority reporting for a minimum of 5 years.
    await prisma.user.update({
      where: { id: expert.user_id },
      data: {
        email: `deleted_${expert.user_id}_${Date.now()}@erasure.local`,
        phone: null,
        password_hash: null,
        is_verified: false,
        verification_code: null,
        verification_expires_at: null,
        reset_token: null,
        reset_token_expires_at: null,
        account_deleted: true,
        // name kept for DAC7 tax reporting
      },
    });

    // ── 7. Invalidate all sessions ─────────────────────────────────────────────
    await prisma.refreshToken.deleteMany({
      where: { user_id: expert.user_id },
    });

    // ── 8. Remove from Webflow (fire-and-forget — GDPR deletion must not block) ─
    webflowService.deleteExpertFromWebflow(expert.id, expert.webflow_item_id)
      .catch(err => console.error("[GDPR] Webflow deletion failed:", err.message));

    // ── 9. Audit log (written after wipe — uses expert.id which still exists) ──
    await logAudit(
      req.user.id,
      "GDPR_DELETE",
      "EXPERT",
      expert.id,
      `Account erased. User ID: ${
        expert.user_id
      }. Confirmed by: ${confirm_email.trim()}`
    );

    console.log(
      `[GDPR] Expert ${id} (User ${expert.user_id}) erased by admin ${req.user.id}`
    );

    return res.json({ deleted: true });
  } catch (err) {
    console.error("[GDPR] Expert deletion failed:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent list ──────────────────────────────────────────────────────────────

async function getParentDetail(req, res) {
  const { id } = req.params;
  try {
    const parentId = parseInt(id);
    const [parent, currentTc, tcAcceptances, tcAtReg, marketingConsent] = await Promise.all([
      prisma.user.findUnique({
        where: { id: parentId },
        select: {
          id: true, name: true, email: true, phone: true,
          role: true, is_verified: true, parent_status: true, created_at: true,
          _count: { select: { bookings_as_parent: true } },
        },
      }),
      prisma.legalDocument.findFirst({ where: { type: 'TERMS_CONDITIONS' }, orderBy: { effective_from: 'desc' } }),
      prisma.tcAcceptance.findMany({
        where: { user_id: parentId },
        orderBy: { accepted_at: 'desc' },
        select: { version: true, accepted_at: true },
      }),
      // Registration-time T&C stored as tc_version on PrivacyPolicyAcceptance
      prisma.privacyPolicyAcceptance.findFirst({
        where: { user_id: parentId, tc_version: { not: null } },
        orderBy: { accepted_at: 'desc' },
        select: { tc_version: true, accepted_at: true },
      }),
      // Marketing consent — decoupled from legal-document acceptances (own table)
      prisma.marketingConsent.findUnique({ where: { user_id: parentId } }),
    ]);

    if (!parent || parent.role !== 'PARENT') {
      return res.status(404).json({ error: 'Parent not found' });
    }

    const latestTcVersion  = tcAcceptances[0]?.version ?? tcAtReg?.tc_version ?? null;

    return res.json({
      ...parent,
      legal_consents: {
        current_tc_version: currentTc?.version ?? null,
        tc_compliant: !!(currentTc && latestTcVersion === currentTc.version),
        tc_acceptances: tcAcceptances,
        tc_at_registration: tcAtReg ?? null,
        marketing_consent: {
          consent: marketingConsent?.consent ?? false,
          accepted_at: marketingConsent?.accepted_at ?? null,
          withdrawn_at: marketingConsent?.withdrawn_at ?? null,
          source: marketingConsent?.source ?? null,
        },
      },
    });
  } catch (err) {
    console.error('[ADMIN] getParentDetail error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

// ─── GET /admin/compliance/parents ────────────────────────────────────────────

async function getParentComplianceList(req, res) {
  const page   = Math.max(1, parseInt(req.query.page)  || 1);
  const limit  = Math.min(100, parseInt(req.query.limit) || 20);
  const filter = req.query.filter || 'all';   // 'all' | 'non_compliant'
  const search = req.query.search?.trim() || '';

  try {
    const currentTc = await prisma.legalDocument.findFirst({ where: { type: 'TERMS_CONDITIONS' }, orderBy: { effective_from: 'desc' } });

    const whereUser = { role: 'PARENT' };
    if (search) {
      whereUser.OR = [
        { name:  { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    const allParents = await prisma.user.findMany({
      where: whereUser,
      orderBy: { created_at: 'desc' },
      select: {
        id: true, name: true, email: true, created_at: true, parent_status: true,
        tc_acceptances: {
          orderBy: { accepted_at: 'desc' },
          take: 1,
          select: { version: true, accepted_at: true },
        },
      },
    });

    // Fetch the latest registration-time TC for each parent in one query
    const regTcMap = {};
    if (currentTc) {
      const regTcRows = await prisma.privacyPolicyAcceptance.findMany({
        where: { user_id: { in: allParents.map((p) => p.id) }, tc_version: { not: null } },
        orderBy: { accepted_at: 'desc' },
        select: { user_id: true, tc_version: true, accepted_at: true },
      });
      // Keep only the latest per user
      for (const row of regTcRows) {
        if (!regTcMap[row.user_id]) regTcMap[row.user_id] = row;
      }
    }

    const enriched = allParents.map((p) => {
      const latestTcBooking = p.tc_acceptances[0] ?? null;
      const latestTcReg = regTcMap[p.id] ?? null;

      const latestTcVersion = latestTcBooking?.version ?? latestTcReg?.tc_version ?? null;
      const latestTcAt      = latestTcBooking?.accepted_at ?? latestTcReg?.accepted_at ?? null;

      const tcCompliant = !!(currentTc && latestTcVersion === currentTc.version);

      return {
        id: p.id, name: p.name, email: p.email,
        created_at: p.created_at, parent_status: p.parent_status,
        tc_version:    latestTcVersion,
        tc_accepted_at: latestTcAt,
        tc_compliant:  tcCompliant,
        compliant: tcCompliant,
      };
    });

    const filtered = filter === 'non_compliant'
      ? enriched.filter((p) => !p.compliant)
      : enriched;

    const total = filtered.length;
    const data  = filtered.slice((page - 1) * limit, page * limit);

    return res.json({
      data,
      total,
      page,
      pages: Math.ceil(total / limit),
      current_tc_version: currentTc?.version ?? null,
    });
  } catch (err) {
    console.error('[ADMIN] getParentComplianceList error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

// ─── Expert XLSX export ────────────────────────────────────────────────────────

const QUAL_LABELS = {
  LACTATION_CONSULTANT:      "Lactation Consultant (IBCLC)",
  BREASTFEEDING_COUNSELLOR:  "Breastfeeding Counsellor",
  INFANT_SLEEP_CONSULTANT:   "Infant Sleep Consultant",
  DOULA:                     "Doula",
  MIDWIFE:                   "Midwife",
  BABY_OSTEOPATH:            "Baby Osteopath",
  PAEDIATRIC_NUTRITIONIST:   "Paediatric Nutritionist",
  EARLY_YEARS_SPECIALIST:    "Early Years Specialist",
  POSTNATAL_PHYSIOTHERAPIST: "Postnatal Physiotherapist",
  PARENTING_COACH:           "Parenting Coach",
  DIETITIAN:                 "Dietitian",
  PEDAGOGIST:                "Pedagogist",
  OTHER:                     "Other",
};

async function exportExperts(req, res) {
  const { status, search, city, qualification, from, to } = req.query;

  const where = { user: { role: "EXPERT" } };

  if (status === "DELETED") {
    where.user = { ...where.user, account_deleted: true };
  } else if (status && VALID_STATUSES.includes(status)) {
    where.status = status;
    if (status === "SUSPENDED") {
      where.user = { ...where.user, account_deleted: false };
    }
  }
  if (search?.trim()) {
    where.user = { ...where.user, name: { contains: search.trim(), mode: "insensitive" } };
  }
  if (city?.trim()) where.address_city = { contains: city.trim(), mode: "insensitive" };
  if (qualification && VALID_QUALIFICATION_TYPES.includes(qualification)) {
    where.qualifications = { some: { type: qualification } };
  }
  if (from || to) {
    where.user = {
      ...where.user,
      created_at: {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to   ? { lte: new Date(to + "T23:59:59.999Z") } : {}),
      },
    };
  }

  try {
    const experts = await prisma.expert.findMany({
      where,
      select: {
        status: true,
        user: { select: { name: true, email: true, created_at: true } },
        qualifications: { select: { type: true } },
      },
      orderBy: { user: { created_at: "desc" } },
    });

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Sage Nest";
    const sheet = workbook.addWorksheet("Experts");

    sheet.columns = [
      { header: "First Name",           key: "first_name",    width: 20 },
      { header: "Surname",              key: "surname",       width: 20 },
      { header: "Email",                key: "email",         width: 32 },
      { header: "Date of Registration", key: "registered_at", width: 22 },
      { header: "Qualifications",       key: "qualifications",width: 48 },
      { header: "Status",               key: "status",        width: 16 },
    ];

    sheet.getRow(1).eachCell((cell) => {
      cell.font      = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill      = { type: "pattern", pattern: "solid", fgColor: { argb: "FF445446" } };
      cell.alignment = { vertical: "middle" };
    });

    experts.forEach((e) => {
      const parts    = (e.user.name || "").trim().split(/\s+/);
      const surname  = parts.length > 1 ? parts.pop() : "";
      const firstName = parts.join(" ");
      const quals    = e.qualifications
        .map((q) => QUAL_LABELS[q.type] || q.type)
        .join(", ") || "—";

      sheet.addRow({
        first_name:    firstName,
        surname,
        email:         e.user.email,
        registered_at: e.user.created_at
          ? new Date(e.user.created_at).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })
          : "—",
        qualifications: quals,
        status:        e.status,
      });
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="experts_export_${new Date().toISOString().slice(0, 10)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error("[exportExperts]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function listParents(req, res) {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(
    100,
    Math.max(1, parseInt(req.query.limit) || PAGE_LIMIT)
  );
  const skip = (page - 1) * limit;
  const { status, search, from, to } = req.query;

  // null parent_status is treated as ACTIVE (pre-migration rows)
  const baseWhere = { role: "PARENT", account_deleted: false };
  const where = { ...baseWhere };
  const andConditions = [];

  if (status && ["ACTIVE", "SUSPENDED"].includes(status)) {
    if (status === "ACTIVE") {
      // Prisma doesn't allow null in an `in` array for enums — use OR instead
      andConditions.push({ OR: [{ parent_status: "ACTIVE" }, { parent_status: null }] });
    } else {
      where.parent_status = status;
    }
  }
  if (search?.trim()) {
    andConditions.push({
      OR: [
        { name:  { contains: search.trim(), mode: "insensitive" } },
        { email: { contains: search.trim(), mode: "insensitive" } },
      ],
    });
  }
  if (from || to) {
    where.created_at = {};
    if (from) where.created_at.gte = new Date(from);
    if (to)   where.created_at.lte = new Date(to + "T23:59:59.999Z");
  }
  if (andConditions.length > 0) where.AND = andConditions;

  // filterWhere: search + date only, no status, for accurate per-status counts
  const filterAndConds = [];
  if (search?.trim()) {
    filterAndConds.push({
      OR: [
        { name:  { contains: search.trim(), mode: "insensitive" } },
        { email: { contains: search.trim(), mode: "insensitive" } },
      ],
    });
  }
  const filterWhere = { ...baseWhere };
  if (from || to) {
    filterWhere.created_at = {
      ...(from ? { gte: new Date(from) } : {}),
      ...(to   ? { lte: new Date(to + "T23:59:59.999Z") } : {}),
    };
  }
  if (filterAndConds.length) filterWhere.AND = filterAndConds;

  try {
    const [total, data, activeCount, suspendedCount] =
      await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            created_at: true,
            is_verified: true,
            parent_status: true,
            _count: { select: { bookings_as_parent: true } },
          },
          orderBy: { created_at: "desc" },
          skip,
          take: limit,
        }),
        // null = ACTIVE for count (Prisma doesn't allow null in enum `in` — use OR)
        prisma.user.count({
          where: {
            ...filterWhere,
            AND: [...(filterWhere.AND || []), { OR: [{ parent_status: "ACTIVE" }, { parent_status: null }] }],
          },
        }),
        prisma.user.count({
          where: { ...filterWhere, parent_status: "SUSPENDED" },
        }),
      ]);

    return res.json({
      data,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      counts: {
        all: activeCount + suspendedCount,
        ACTIVE: activeCount,
        SUSPENDED: suspendedCount,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent XLSX export ────────────────────────────────────────────────────────

async function exportParents(req, res) {
  const { status, search, from, to } = req.query;

  const baseWhere = { role: "PARENT", account_deleted: false };
  const where = { ...baseWhere };
  const andConditions = [];

  if (status && ["ACTIVE", "SUSPENDED"].includes(status)) {
    if (status === "ACTIVE") {
      andConditions.push({ OR: [{ parent_status: "ACTIVE" }, { parent_status: null }] });
    } else {
      where.parent_status = status;
    }
  }
  if (search?.trim()) {
    andConditions.push({
      OR: [
        { name:  { contains: search.trim(), mode: "insensitive" } },
        { email: { contains: search.trim(), mode: "insensitive" } },
      ],
    });
  }
  if (from || to) {
    where.created_at = {};
    if (from) where.created_at.gte = new Date(from);
    if (to)   where.created_at.lte = new Date(to + "T23:59:59.999Z");
  }
  if (andConditions.length > 0) where.AND = andConditions;

  try {
    const rows = await prisma.user.findMany({
      where,
      select: { name: true, email: true, created_at: true, parent_status: true },
      orderBy: { created_at: "desc" },
    });

    const workbook  = new ExcelJS.Workbook();
    workbook.creator = "Sage Nest";
    const sheet = workbook.addWorksheet("Parents");

    sheet.columns = [
      { header: "First Name",          key: "first_name",   width: 20 },
      { header: "Surname",             key: "surname",      width: 20 },
      { header: "Email",               key: "email",        width: 32 },
      { header: "Date of Registration",key: "registered_at",width: 22 },
      { header: "Status",              key: "status",       width: 14 },
    ];

    // Style header row
    sheet.getRow(1).eachCell((cell) => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF445446" } };
      cell.alignment = { vertical: "middle" };
    });

    rows.forEach((r) => {
      const parts     = (r.name || "").trim().split(/\s+/);
      const surname   = parts.length > 1 ? parts.pop() : "";
      const firstName = parts.join(" ");
      sheet.addRow({
        first_name:   firstName,
        surname,
        email:        r.email,
        registered_at: r.created_at
          ? new Date(r.created_at).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })
          : "—",
        status: r.parent_status || "ACTIVE",
      });
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="parents_export_${new Date().toISOString().slice(0,10)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error("[exportParents]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent bookings ───────────────────────────────────────────────────────────

async function listParentBookings(req, res) {
  const { id } = req.params;
  try {
    const bookings = await prisma.booking.findMany({
      where:   { parent_id: parseInt(id) },
      omit:    { expert_note: true },
      orderBy: { scheduled_at: "desc" },
      take: 50,
      include: {
        service: {
          select: { title: true, duration_minutes: true, price: true },
        },
        expert: { select: { timezone: true, user: { select: { name: true } } } },
      },
    });
    return res.json(bookings);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent status actions ─────────────────────────────────────────────────────

async function activateParent(req, res) {
  const { id } = req.params;
  try {
    const user = await prisma.user.findUnique({ where: { id: parseInt(id) } });
    if (!user || user.role !== "PARENT")
      return res.status(404).json({ error: "Parent not found" });
    await prisma.user.update({
      where: { id: parseInt(id) },
      data: { parent_status: "ACTIVE" },
    });
    await logAudit(req.user.id, "ACTIVATE_PARENT", "PARENT", parseInt(id));
    return res.json({ message: "Parent account activated" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent suspension preview ────────────────────────────────────────────────
// Returns affected upcoming bookings + their refund consequence before admin
// confirms. No mutations. Used by admin UI to render the confirmation modal.
async function getParentSuspensionPreview(req, res) {
  const parentId = parseInt(req.params.id);
  try {
    const user = await prisma.user.findUnique({ where: { id: parentId } });
    if (!user || user.role !== "PARENT")
      return res.status(404).json({ error: "Parent not found" });

    const upcomingBookings = await prisma.booking.findMany({
      where: {
        parent_id: parentId,
        status: "CONFIRMED",
        scheduled_at: { gt: new Date() },
      },
      select: {
        id: true,
        scheduled_at: true,
        amount: true,
        currency: true,
        transfer_status: true,
        expert: { select: { user: { select: { name: true } } } },
        service: { select: { title: true } },
      },
      orderBy: { scheduled_at: "asc" },
    });

    const bookings = upcomingBookings.map((b) => ({
      id: b.id,
      expertName: b.expert?.user?.name || "Unknown",
      serviceTitle: b.service?.title || "Unknown",
      scheduledAt: b.scheduled_at,
      amount: b.amount,
      currency: b.currency || "EUR",
      // auto_full = funds not yet with expert → full refund automatically
      // manual    = funds already transferred → admin must handle manually
      refundAction: b.transfer_status === "completed" ? "manual" : "auto_full",
    }));

    return res.json({ upcomingBookingCount: bookings.length, bookings });
  } catch (err) {
    console.error("[getParentSuspensionPreview]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Suspend parent ───────────────────────────────────────────────────────────
// 1. Lock account + invalidate sessions immediately (in one transaction)
// 2. Cancel all upcoming confirmed bookings
//    - transfer_status !== 'completed' → auto full refund via Stripe
//    - transfer_status === 'completed' → cancel + flag for manual handling
// 3. Email each affected expert (fire-and-forget)
// 4. Email the parent (fire-and-forget)
async function suspendParent(req, res) {
  const parentId = parseInt(req.params.id);
  const { reason } = req.body; // 'fraud' | 'abuse' | 'admin_error' | 'closure_request'

  try {
    const user = await prisma.user.findUnique({
      where: { id: parentId },
      include: {
        bookings_as_parent: {
          where: {
            status: "CONFIRMED",
            scheduled_at: { gt: new Date() },
          },
          include: {
            expert: { select: { timezone: true, user: { select: { name: true, email: true, language: true } } } },
            service: { select: { title: true, cluster: true } },
          },
        },
      },
    });

    if (!user || user.role !== "PARENT")
      return res.status(404).json({ error: "Parent not found" });

    // Step 1: lock account and kill sessions atomically
    await prisma.$transaction([
      prisma.user.update({
        where: { id: parentId },
        data: {
          parent_status: "SUSPENDED",
          suspension_reason: reason || null,
        },
      }),
      prisma.refreshToken.deleteMany({ where: { user_id: parentId } }),
    ]);

    // Step 2: cancel each upcoming booking and refund where possible.
    // Payout rule (Francesca Lotta, 16 July 2026, decided): a platform-initiated
    // cancellation is treated as a parent cancellation occurring at the moment of
    // closure — the standard timing tiers apply (same as cancelBooking), not a
    // hardcoded full refund. No automatic refund where the cancellation is for
    // fraud/abuse, or where the charge already has an open dispute/chargeback —
    // those go straight to manual review instead.
    const cancelledBookings = [];
    const cancellationNote = `Parent account suspended${reason ? ` — reason: ${reason}` : ""}`;
    const skipAutoRefund = reason === "fraud" || reason === "abuse";

    const bookingSummary = (booking, extra) => ({
      id: booking.id,
      expertName: booking.expert?.user?.name,
      expertEmail: booking.expert?.user?.email,
      expertTimezone: booking.expert?.timezone,
      expertLanguage: booking.expert?.user?.language,
      parentName: user.name,
      free: !(parseFloat(booking.amount) > 0),
      serviceTitle: booking.service?.title,
      isEvent: isEventService(booking.service),
      scheduledAt: booking.scheduled_at,
      refundIssued: false,
      manualRequired: false,
      ...extra,
    });

    for (const booking of user.bookings_as_parent) {
      try {
        const amount = parseFloat(booking.amount);
        const transferDone = booking.transfer_status === "completed";

        if (transferDone) {
          // Funds already with expert — cancel but do NOT auto-refund.
          // Leave transfer_status as "completed" (accurate audit trail).
          // Flag clearly so admin knows manual action is required.
          await prisma.booking.update({
            where: { id: booking.id },
            data: {
              status: "CANCELLED",
              cancellation_reason: cancellationNote,
              cancelled_at: new Date(),
              internal_admin_note:
                "Parent suspended after payout completed. Manual refund decision required — expert may be owed compensation.",
            },
          });
          cancelledBookings.push(bookingSummary(booking, { manualRequired: true }));
        } else if (skipAutoRefund || booking.is_disputed) {
          // Fraud/abuse cancellation, or the charge already has an open
          // dispute/chargeback — no automatic refund; manual review required.
          const manualNote = skipAutoRefund
            ? `Parent account suspended — reason: ${reason}. No automatic refund issued (fraud/abuse). Manual review required.`
            : "Parent account suspended while a payment dispute is open on this booking. No automatic refund issued. Manual review required.";
          await prisma.booking.update({
            where: { id: booking.id },
            data: {
              status: "CANCELLED",
              cancellation_reason: cancellationNote,
              cancelled_at: new Date(),
              transfer_status: "skipped",
              internal_admin_note: manualNote,
            },
          });
          cancelledBookings.push(bookingSummary(booking, { manualRequired: true }));
        } else if (booking.stripe_payment_intent_id) {
          // Funds not yet transferred — tiered refund, same rule as a parent
          // cancelling directly (sessions: 24 h / 12 h tiers; events: 48 h online / 7 days in-person —
          // see utils/refundPolicy.js), floored by the worst tier this booking
          // already reached via reschedule.
          const hoursUntilSession = (booking.scheduled_at.getTime() - Date.now()) / (1000 * 60 * 60);
          const tierAtCancellation = refundTierPercent({ isEvent: isEventService(booking.service), format: booking.format, hoursUntil: hoursUntilSession });
          const refundPercent = Math.min(tierAtCancellation, booking.min_refund_percent);

          let chargeId = booking.stripe_charge_id;
          if (!chargeId) {
            const pi = await stripe.paymentIntents.retrieve(
              booking.stripe_payment_intent_id
            );
            chargeId = pi.latest_charge;
          }

          if (refundPercent > 0 && chargeId) {
            const refundAmountPence = Math.round((amount * 100 * refundPercent) / 100);
            try {
              const { refund: stripeRefund, platformFunded } = await createRefundWithFallback({
                bookingId: booking.id,
                chargeId,
                amountPence: refundAmountPence,
                idempotencyKey: `booking-${booking.id}-suspend-${refundPercent}pct`,
                shouldReverseTransfer: true,
              });

              await prisma.booking.update({
                where: { id: booking.id },
                data: {
                  status: "REFUNDED",
                  cancellation_reason: cancellationNote,
                  cancelled_at: new Date(),
                  transfer_status: "skipped",
                  stripe_refund_id: stripeRefund.id,
                  refund_status: stripeRefund.status,
                  refund_amount: refundAmountPence / 100,
                  refunded_at: new Date(),
                  ...(platformFunded
                    ? {
                        internal_admin_note: `Platform-funded refund (${refundPercent}%): expert transfer reversal failed — expert balance recovery required.`,
                      }
                    : {}),
                },
              });
              cancelledBookings.push(bookingSummary(booking, { refundIssued: true }));
            } catch (stripeErr) {
              if (stripeErr?.code === "charge_already_refunded") {
                // Already refunded externally — just mark REFUNDED and move on
                await prisma.booking.update({
                  where: { id: booking.id },
                  data: {
                    status: "REFUNDED",
                    cancellation_reason: cancellationNote,
                    cancelled_at: new Date(),
                    transfer_status: "skipped",
                  },
                });
                cancelledBookings.push(bookingSummary(booking, { refundIssued: true }));
                continue;
              }
              // Stripe unexpectedly rejected refund — cancel and flag for manual
              await prisma.booking.update({
                where: { id: booking.id },
                data: {
                  status: "CANCELLED",
                  cancellation_reason: cancellationNote,
                  cancelled_at: new Date(),
                  transfer_status: "skipped",
                  internal_admin_note: `Refund failed during parent suspension: ${stripeErr.message}. Manual refund required.`,
                },
              });
              cancelledBookings.push(bookingSummary(booking, { manualRequired: true }));
              console.error(
                `[suspendParent] Stripe refund failed for booking ${booking.id}:`,
                stripeErr.message
              );
              continue;
            }
          } else {
            // 0% tier (cancelled <12h before session) or no charge on record —
            // a legitimately calculated no-refund outcome, not a manual case.
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                status: "CANCELLED",
                cancellation_reason: cancellationNote,
                cancelled_at: new Date(),
                transfer_status: "skipped",
              },
            });
            cancelledBookings.push(bookingSummary(booking));
          }
        } else {
          // No payment captured (e.g. PENDING_PAYMENT that slipped through) — just cancel
          await prisma.booking.update({
            where: { id: booking.id },
            data: {
              status: "CANCELLED",
              cancellation_reason: cancellationNote,
              cancelled_at: new Date(),
            },
          });
          cancelledBookings.push(bookingSummary(booking));
        }
      } catch (bookingErr) {
        console.error(
          `[suspendParent] Failed to process booking ${booking.id}:`,
          bookingErr
        );
        logAudit(
          req.user.id,
          "SUSPEND_PARENT_BOOKING_ERROR",
          "BOOKING",
          booking.id,
          `Failed to cancel/refund booking during parent suspension: ${bookingErr.message}`
        );
      }
    }

    // Step 3: audit log
    await logAudit(
      req.user.id,
      "SUSPEND_PARENT",
      "PARENT",
      parentId,
      `Account suspended${reason ? ` — reason: ${reason}` : ""}. ${cancelledBookings.length} booking(s) cancelled.`
    );

    // Step 4: email each affected expert (fire-and-forget)
    for (const b of cancelledBookings) {
      if (b.expertEmail) {
        const expertLanguage = b.expertLanguage || "en";
        getLegalDocLinks(expertLanguage).then(({ policyUrl }) => {
          sendPlatformCancellationEmailToExpert({
            to: b.expertEmail,
            expertName: b.expertName,
            parentName: b.parentName,
            serviceTitle: b.serviceTitle,
            scheduledAt: b.scheduledAt,
            bookingId: b.id,
            timezone: b.expertTimezone,
            language: expertLanguage,
            policyUrl,
            cancellationType: "account_closure",
          });
        }).catch((e) =>
          console.error(
            `[Email] Expert suspension cancellation email failed for booking ${b.id}:`,
            e.message
          )
        );
      }
    }

    // Step 4b: one cancellation email per booking to the parent, so each event
    // leaves their calendar (fire-and-forget). The suspension email below is a
    // single summary and carries no calendar file.
    for (const b of cancelledBookings) {
      sendPlatformCancellationEmailToParent({
        to: user.email,
        parentName: user.name,
        expertName: b.expertName || "your specialist",
        serviceTitle: b.serviceTitle || "the session",
        scheduledAt: b.scheduledAt,
        bookingId: b.id,
        timezone: user.timezone || b.expertTimezone,
        language: user.language,
        refundOutcome: b.manualRequired ? "review" : b.refundIssued ? "issued" : b.free ? "free" : "none",
        isEvent: b.isEvent,
        cancellationType: "account_closure",
      }).catch((e) =>
        console.error(`[Email] Parent cancellation email failed for booking ${b.id}:`, e.message)
      );
    }

    // Step 5: email parent (fire-and-forget)
    sendParentSuspendedEmail({
      to: user.email,
      parentName: user.name,
      cancelledBookingCount: cancelledBookings.length,
      language: user.language,
    }).catch((e) =>
      console.error("[Email] Parent suspension email failed:", e.message)
    );

    return res.json({
      message: "Parent account suspended",
      cancelledBookings: cancelledBookings.length,
      manualRefundsRequired: cancelledBookings.filter((b) => b.manualRequired).length,
    });
  } catch (err) {
    console.error("[suspendParent]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Parent GDPR deletion ──────────────────────────────────────────────────────

async function gdprDeleteParent(req, res) {
  const { id } = req.params;
  const { confirm_email } = req.body;

  if (!confirm_email?.trim()) {
    return res.status(400).json({ error: "confirm_email is required." });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: parseInt(id) },
      include: {
        bookings_as_parent: {
          where: {
            status: { in: ["PENDING_PAYMENT", "CONFIRMED"] },
            scheduled_at: { gt: new Date() },
          },
        },
      },
    });

    if (!user || user.role !== "PARENT")
      return res.status(404).json({ error: "Parent not found" });
    if (user.account_deleted)
      return res
        .status(400)
        .json({ error: "This account has already been deleted." });
    if (confirm_email.trim().toLowerCase() !== user.email.toLowerCase()) {
      return res.status(400).json({
        error: "Email confirmation does not match this parent's account.",
      });
    }

    // Hard block: upcoming bookings must be resolved before erasure.
    if (user.bookings_as_parent.length > 0) {
      return res.status(409).json({
        error: `This account cannot be erased while there are upcoming bookings. Cancel or complete the ${user.bookings_as_parent.length} upcoming booking${user.bookings_as_parent.length !== 1 ? "s" : ""} first.`,
        code: "UPCOMING_BOOKINGS",
      });
    }

    // Hard block: pending refunds or open disputes must be resolved first.
    const pendingTxCount = await prisma.booking.count({
      where: {
        parent_id: parseInt(id),
        OR: [{ refund_status: "pending" }, { is_disputed: true }],
      },
    });
    if (pendingTxCount > 0) {
      return res.status(409).json({
        error: `This account cannot be erased until all pending refunds and open disputes are resolved. ${pendingTxCount} unresolved transaction${pendingTxCount !== 1 ? "s" : ""} found.`,
        code: "PENDING_TRANSACTIONS",
      });
    }

    // ── 1. Anonymise User record ───────────────────────────────────────────────
    const ts = Date.now();
    await prisma.user.update({
      where: { id: parseInt(id) },
      data: {
        name: "Deleted User",
        email: `deleted_${id}_${ts}@erasure.local`,
        phone: null,
        password_hash: null,
        verification_code: null,
        reset_token: null,
        account_deleted: true,
        parent_status: null,
      },
    });

    // ── 2. Remove free-text from booking records ───────────────────────────────
    // Financial fields (amount, stripe IDs, refund status, expert_id) are kept
    // for legal, tax, and DAC7 compliance. Only parent-authored text is erased.
    await prisma.booking.updateMany({
      where: { parent_id: parseInt(id) },
      data: {
        cancellation_reason: null,
        dispute_reason:      null,
      },
    });

    // ── 3. Invalidate all sessions ─────────────────────────────────────────────
    await prisma.refreshToken.deleteMany({ where: { user_id: parseInt(id) } });

    // ── 4. Log audit ───────────────────────────────────────────────────────────
    await logAudit(
      req.user.id,
      "GDPR_DELETE_PARENT",
      "PARENT",
      parseInt(id),
      `Account erased. Confirmed by: ${confirm_email.trim()}`
    );

    console.log(`[GDPR] Parent ${id} erased by admin ${req.user.id}`);
    return res.json({ deleted: true });
  } catch (err) {
    console.error("[GDPR] Parent deletion failed:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Expert yearly financial summary ─────────────────────────────────────────

async function getExpertYearlySummary(req, res) {
  const { id } = req.params;
  const year        = parseInt(req.query.year) || new Date().getFullYear();
  const statusParam = req.query.status || "ALL"; // "ALL" | "CONFIRMED" | "COMPLETED"

  const from = new Date(`${year}-01-01T00:00:00.000Z`);
  const to   = new Date(`${year + 1}-01-01T00:00:00.000Z`);

  const earningsStatus =
    statusParam === "CONFIRMED" ? "CONFIRMED" :
    statusParam === "COMPLETED" ? "COMPLETED" :
    { in: ["CONFIRMED", "COMPLETED"] };

  try {
    const expert = await prisma.expert.findUnique({ where: { id: parseInt(id) } });
    if (!expert) return res.status(404).json({ error: "Expert not found" });

    // Earnings: filtered by statusParam (CONFIRMED, COMPLETED, or both)
    const earnings = await prisma.booking.aggregate({
      where: {
        expert_id: expert.id,
        status: earningsStatus,
        scheduled_at: { gte: from, lt: to },
      },
      _sum:   { amount: true, platform_fee: true },
      _count: { id: true },
    });

    // Refunds: REFUNDED bookings scheduled in the year
    const refunds = await prisma.booking.aggregate({
      where: {
        expert_id: expert.id,
        status: "REFUNDED",
        scheduled_at: { gte: from, lt: to },
      },
      _sum:   { amount: true },
      _count: { id: true },
    });

    const totalGross     = parseFloat(earnings._sum.amount       ?? 0);
    const totalFees      = parseFloat(earnings._sum.platform_fee ?? 0);
    const totalNet       = totalGross - totalFees;
    const completedCount = earnings._count.id;
    const refundCount    = refunds._count.id;
    const totalRefunded  = parseFloat(refunds._sum.amount ?? 0);

    return res.json({
      year,
      currency:           expert.currency || "EUR",
      total_gross:        totalGross,
      total_fees:         totalFees,
      total_net:          totalNet,
      completed_sessions: completedCount,
      refund_count:       refundCount,
      total_refunded:     totalRefunded,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Payment status helper ────────────────────────────────────────────────────

function buildTransactionWhere({ payment_status, from, to, search } = {}) {
  const where = {};

  if (payment_status && payment_status !== "ALL") {
    switch (payment_status) {
      case "succeeded":
        where.status = { in: ["CONFIRMED", "COMPLETED"] };
        where.stripe_payment_intent_id = { not: null };
        break;
      case "refunded":
        // Covers explicit REFUNDED status, CANCELLED bookings where payment was
        // captured, and partial refunds (which leave the booking CONFIRMED/COMPLETED).
        where.AND = [
          {
            OR: [
              { status: "REFUNDED" },
              { status: "CANCELLED", stripe_payment_intent_id: { not: null } },
              { refund_status: "succeeded" },
            ],
          },
        ];
        break;
      case "pending":
        where.status = "PENDING_PAYMENT";
        break;
      case "failed":
        // Only true payment failures: booking cancelled before any payment was captured
        where.status = "CANCELLED";
        where.stripe_payment_intent_id = null;
        break;
      case "transfer_failed":
        where.status = { in: ["CONFIRMED", "COMPLETED"] };
        where.transfer_status = "failed";
        break;
    }
  }

  if (from || to) {
    where.scheduled_at = {
      ...(from ? { gte: new Date(from) } : {}),
      ...(to ? { lte: new Date(to) } : {}),
    };
  }

  if (search && search.trim()) {
    const term = search.trim();
    const termInt = parseInt(term);
    const orClauses = [
      { parent: { name: { contains: term, mode: "insensitive" } } },
      { expert: { user: { name: { contains: term, mode: "insensitive" } } } },
    ];
    if (!isNaN(termInt)) orClauses.push({ id: termInt });
    // If a payment_status filter already uses where.AND (e.g. "refunded"), nest the
    // search OR inside AND to avoid clobbering it at the top level
    if (where.AND) {
      where.AND.push({ OR: orClauses });
    } else {
      where.OR = orClauses;
    }
  }

  return where;
}

// ─── Transaction list ─────────────────────────────────────────────────────────

async function listTransactions(req, res) {
  const { search, payment_status, from, to, page = 1, limit = 25 } = req.query;

  try {
    const where = buildTransactionWhere({ payment_status, from, to, search });
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const take = parseInt(limit);

    const [
      transactions, total,
      cAll, cSucceeded, cRefunded, cPending, cFailed, cTransferFailed,
    ] = await Promise.all([
      prisma.booking.findMany({
        where,
        orderBy: { scheduled_at: "desc" },
        skip,
        take,
        include: {
          parent:  { select: { id: true, name: true, email: true } },
          expert:  { select: { id: true, user: { select: { name: true, email: true } } } },
          service: { select: { title: true, cluster: true } },
        },
      }),
      prisma.booking.count({ where }),
      prisma.booking.count({ where: buildTransactionWhere({ from, to, search }) }),
      prisma.booking.count({ where: buildTransactionWhere({ payment_status: "succeeded",      from, to, search }) }),
      prisma.booking.count({ where: buildTransactionWhere({ payment_status: "refunded",       from, to, search }) }),
      prisma.booking.count({ where: buildTransactionWhere({ payment_status: "pending",        from, to, search }) }),
      prisma.booking.count({ where: buildTransactionWhere({ payment_status: "failed",         from, to, search }) }),
      prisma.booking.count({ where: buildTransactionWhere({ payment_status: "transfer_failed",from, to, search }) }),
    ]);

    return res.json({
      transactions,
      total,
      page: parseInt(page),
      limit: take,
      counts: {
        ALL:             cAll,
        succeeded:       cSucceeded,
        refunded:        cRefunded,
        pending:         cPending,
        failed:          cFailed,
        transfer_failed: cTransferFailed,
      },
    });
  } catch (err) {
    console.error("[ADMIN] listTransactions error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Transaction CSV export ───────────────────────────────────────────────────

async function exportTransactionsXlsx(req, res) {
  const { search, payment_status, from, to } = req.query;

  try {
    const where = buildTransactionWhere({ payment_status, from, to, search });

    const transactions = await prisma.booking.findMany({
      where,
      orderBy: { scheduled_at: "desc" },
      include: {
        parent:  { select: { name: true, email: true } },
        expert:  { select: { user: { select: { name: true, email: true } } } },
        service: { select: { title: true } },
      },
    });

    const paymentStatusLabel = (t) => {
      if (["CONFIRMED", "COMPLETED"].includes(t.status) && t.stripe_payment_intent_id) return "Succeeded";
      if (t.status === "REFUNDED")        return "Refunded";
      if (t.status === "PENDING_PAYMENT") return "Pending";
      if (t.status === "CANCELLED")       return "Failed";
      return "Failed";
    };

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Sage Nest";
    const sheet = workbook.addWorksheet("Transactions");

    sheet.columns = [
      { header: "Booking ID",               key: "booking_id",     width: 14 },
      { header: "Session Date",             key: "session_date",   width: 16 },
      { header: "Parent Name",              key: "parent_name",    width: 24 },
      { header: "Parent Email",             key: "parent_email",   width: 32 },
      { header: "Specialist Name",          key: "expert_name",    width: 24 },
      { header: "Specialist Email",         key: "expert_email",   width: 32 },
      { header: "Service",                  key: "service",        width: 28 },
      { header: "Currency",                 key: "currency",       width: 10 },
      { header: "Amount",                   key: "amount",         width: 14 },
      { header: "Platform Fee",             key: "fee",            width: 16 },
      { header: "Specialist Payout",        key: "payout",         width: 20 },
      { header: "Payment Status",           key: "payment_status", width: 16 },
      { header: "Booking Status",           key: "booking_status", width: 16 },
      { header: "Stripe Payment Intent ID", key: "stripe_pi",      width: 36 },
      { header: "Transfer Status",          key: "transfer_status",width: 16 },
    ];

    sheet.getRow(1).eachCell((cell) => {
      cell.font      = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill      = { type: "pattern", pattern: "solid", fgColor: { argb: "FF445446" } };
      cell.alignment = { vertical: "middle" };
    });

    for (const t of transactions) {
      const amount = parseFloat(t.amount       || 0);
      const fee    = parseFloat(t.platform_fee || 0);
      const payout = amount - fee;
      sheet.addRow({
        booking_id:     t.id,
        session_date:   t.scheduled_at ? new Date(t.scheduled_at).toISOString().split("T")[0] : "",
        parent_name:    t.parent?.name          || "",
        parent_email:   t.parent?.email         || "",
        expert_name:    t.expert?.user?.name    || "",
        expert_email:   t.expert?.user?.email   || "",
        service:        t.service?.title        || "",
        currency:       t.currency              || "EUR",
        amount:         amount.toFixed(2),
        fee:            fee.toFixed(2),
        payout:         payout.toFixed(2),
        payment_status: paymentStatusLabel(t),
        booking_status: t.status,
        stripe_pi:      t.stripe_payment_intent_id || "",
        transfer_status: t.transfer_status         || "",
      });
    }

    const dateStamp = new Date().toISOString().split("T")[0];
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="transactions_${dateStamp}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error("[ADMIN] exportTransactionsXlsx error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}
// ─── Language approval ────────────────────────────────────────────────────────

const DRAFT_CONTENT_FIELDS = [
  'bio', 'expertise', 'summary', 'position', 'session_format',
  'address_street', 'address_city', 'address_postcode', 'address_country', 'timezone',
  'instagram', 'facebook', 'linkedin',
];

async function cleanupStaleDraft(expertId, liveExpert) {
  const draft = await prisma.expertProfileDraft.findUnique({ where: { expert_id: expertId } });
  if (!draft || draft.status !== 'REJECTED') return;
  const hasRealChange =
    DRAFT_CONTENT_FIELDS.some((f) => draft[f] !== liveExpert[f]) ||
    JSON.stringify([...(draft.languages || [])].sort()) !==
    JSON.stringify([...(liveExpert.languages || [])].sort());
  if (!hasRealChange) {
    await prisma.expertProfileDraft.delete({ where: { expert_id: expertId } });
  }
}

async function approveLanguage(req, res) {
  const { id } = req.params;
  const { language } = req.body;
  if (!language?.trim()) return res.status(400).json({ error: 'language is required.' });
  try {
    const expert = await prisma.expert.findUnique({ where: { id: parseInt(id) } });
    if (!expert) return res.status(404).json({ error: 'Expert not found.' });
    if (!expert.pending_languages.includes(language)) {
      return res.status(400).json({ error: 'Language not in pending list.' });
    }
    const updated = await prisma.expert.update({
      where: { id: parseInt(id) },
      data: {
        languages:         [...expert.languages, language],
        pending_languages: expert.pending_languages.filter((l) => l !== language),
      },
    });
    await cleanupStaleDraft(parseInt(id), expert);
    return res.json({ languages: updated.languages, pending_languages: updated.pending_languages });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error.' });
  }
}

async function rejectLanguage(req, res) {
  const { id } = req.params;
  const { language } = req.body;
  if (!language?.trim()) return res.status(400).json({ error: 'language is required.' });
  try {
    const expert = await prisma.expert.findUnique({ where: { id: parseInt(id) } });
    if (!expert) return res.status(404).json({ error: 'Expert not found.' });
    const updated = await prisma.expert.update({
      where: { id: parseInt(id) },
      data: { pending_languages: expert.pending_languages.filter((l) => l !== language) },
    });
    await cleanupStaleDraft(parseInt(id), expert);
    return res.json({ languages: updated.languages, pending_languages: updated.pending_languages });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error.' });
  }
}

// ─── Refund audit log ─────────────────────────────────────────────────────────

async function getRefundLog(req, res) {
  const page  = Math.max(1, parseInt(req.query.page)  || 1);
  const limit = Math.min(50, parseInt(req.query.limit) || 25);
  const skip  = (page - 1) * limit;

  try {
    const [total, logs] = await Promise.all([
      prisma.adminAuditLog.count({ where: { action: "MANUAL_REFUND" } }),
      prisma.adminAuditLog.findMany({
        where:   { action: "MANUAL_REFUND" },
        orderBy: { created_at: "desc" },
        skip,
        take: limit,
      }),
    ]);

    // Enrich with booking data (refund_amount, stripe_refund_id, original amount, parent)
    const bookingIds = [...new Set(logs.map((l) => l.entity_id).filter(Boolean))];
    const bookings = bookingIds.length
      ? await prisma.booking.findMany({
          where:  { id: { in: bookingIds } },
          select: {
            id:              true,
            amount:          true,
            currency:        true,
            refund_amount:   true,
            stripe_refund_id: true,
            parent: { select: { name: true } },
          },
        })
      : [];
    const bookingMap = Object.fromEntries(bookings.map((b) => [b.id, b]));

    // Resolve admin names (no FK — intentional, survives account deletion)
    const adminIds = [...new Set(logs.map((l) => l.admin_id).filter(Boolean))];
    const admins = adminIds.length
      ? await prisma.user.findMany({
          where:  { id: { in: adminIds } },
          select: { id: true, name: true },
        })
      : [];
    const adminMap = Object.fromEntries(admins.map((a) => [a.id, a.name]));

    const enriched = logs.map((l) => ({
      id:              l.id,
      created_at:      l.created_at,
      admin_id:        l.admin_id,
      admin_name:      adminMap[l.admin_id] || "Unknown",
      booking_id:      l.entity_id,
      note:            l.note,
      booking:         bookingMap[l.entity_id] || null,
    }));

    return res.json({
      data: enriched,
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    console.error("[ADMIN] getRefundLog error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Transfer retry / manual resolution ──────────────────────────────────────

async function retryTransfer(req, res) {
  const { id } = req.params;
  try {
    const booking = await prisma.booking.findUnique({ where: { id: parseInt(id) } });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.transfer_status !== "failed") {
      return res.status(400).json({ error: "Only failed transfers can be retried" });
    }
    if (!["CONFIRMED", "COMPLETED"].includes(booking.status)) {
      return res.status(400).json({ error: "Booking must be CONFIRMED or COMPLETED to retry transfer" });
    }
    await prisma.booking.update({
      where: { id: booking.id },
      data: { transfer_status: "pending", transfer_attempts: 0 },
    });
    await logAudit(req.user.id, "RETRY_TRANSFER", "BOOKING", booking.id, "Transfer reset to pending by admin");
    return res.json({ success: true });
  } catch (err) {
    console.error("[ADMIN] retryTransfer error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function markTransferResolved(req, res) {
  const { id } = req.params;
  const { note } = req.body;
  try {
    const booking = await prisma.booking.findUnique({ where: { id: parseInt(id) } });
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.transfer_status !== "failed") {
      return res.status(400).json({ error: "Only failed transfers can be marked resolved" });
    }
    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        transfer_status:    "resolved",
        internal_admin_note: note?.trim() || booking.internal_admin_note,
      },
    });
    await logAudit(req.user.id, "TRANSFER_RESOLVED", "BOOKING", booking.id, note?.trim() || "Marked resolved by admin");
    return res.json({ success: true });
  } catch (err) {
    console.error("[ADMIN] markTransferResolved error:", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Admin notifications (pull-based, computed from live data) ────────────────
// Each notification type is a simple query; add new types here as needed.
async function getAdminNotifications(req, res) {
  try {
    const [pendingDrafts, expertsWithPendingLanguages, pendingServices, pendingServiceDrafts] = await Promise.all([
      prisma.expertProfileDraft.findMany({
        where: { status: "PENDING_REVIEW" },
        include: { expert: { include: { user: { select: { name: true } } } } },
        orderBy: { submitted_at: "desc" },
      }),
      prisma.expert.findMany({
        where: { pending_languages: { isEmpty: false } },
        include: { user: { select: { name: true } } },
      }),
      prisma.service.findMany({
        where: { review_status: "PENDING_REVIEW" },
        include: { expert: { include: { user: { select: { name: true } } } } },
        orderBy: { submitted_at: "desc" },
      }),
      prisma.serviceDraft.findMany({
        where: { status: "PENDING_REVIEW" },
        include: { service: { include: { expert: { include: { user: { select: { name: true } } } } } } },
        orderBy: { submitted_at: "desc" },
      }),
    ]);

    const draftNotifications = pendingDrafts.map((draft) => ({
      id:        `draft_${draft.expert_id}`,
      type:      "EXPERT_DRAFT_PENDING",
      title:     "Profile edit awaiting review",
      body:      `${draft.expert.user.name} submitted a profile update for review.`,
      href:      `/dashboard/admin/experts/${draft.expert_id}`,
      expertId:  draft.expert_id,
      createdAt: draft.submitted_at,
    }));

    const languageNotifications = expertsWithPendingLanguages.map((expert) => {
      const langKey = [...expert.pending_languages].sort().join(",");
      return {
        id:        `lang_${expert.id}_${langKey}`,
        type:      "EXPERT_LANGUAGE_PENDING",
        title:     "Custom language awaiting approval",
        body:      `${expert.user.name} requested to add: ${expert.pending_languages.join(", ")}.`,
        href:      `/dashboard/admin/experts/${expert.id}`,
        expertId:  expert.id,
        createdAt: null,
      };
    });

    const serviceNotifications = pendingServices.map((svc) => ({
      id:        `service_${svc.id}`,
      type:      "SERVICE_PENDING",
      title:     svc.cluster === "EVENT" ? "New event awaiting review" : "New service awaiting review",
      body:      `${svc.expert.user.name} added ${svc.cluster === "EVENT" ? "an event" : "a service"}: "${svc.title}".`,
      href:      `/dashboard/admin/experts/${svc.expert_id}?tab=services`,
      expertId:  svc.expert_id,
      createdAt: svc.submitted_at,
    }));

    const serviceDraftNotifications = pendingServiceDrafts.map((draft) => ({
      id:        `service_draft_${draft.id}`,
      type:      "SERVICE_DRAFT_PENDING",
      title:     draft.service.cluster === "EVENT" ? "Event edit awaiting review" : "Service edit awaiting review",
      body:      `${draft.service.expert.user.name} proposed changes to "${draft.service.title}".`,
      href:      `/dashboard/admin/experts/${draft.service.expert_id}?tab=services`,
      expertId:  draft.service.expert_id,
      createdAt: draft.submitted_at,
    }));

    return res.json([...draftNotifications, ...languageNotifications, ...serviceNotifications, ...serviceDraftNotifications]);
  } catch (err) {
    console.error("[getAdminNotifications]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Webflow manual sync ──────────────────────────────────────────────────────

async function webflowSyncExpert(req, res) {
  const { id } = req.params;
  try {
    const expert = await prisma.expert.findUnique({
      where: { id: parseInt(id) },
      select: { id: true, status: true },
    });
    if (!expert) return res.status(404).json({ error: "Expert not found" });
    if (expert.status !== "APPROVED") {
      return res.status(400).json({ error: "Only APPROVED experts can be synced to Webflow." });
    }

    await webflowService.syncExpert(parseInt(id));
    await webflowService.syncExpertServices(parseInt(id));

    const updated = await prisma.expert.findUnique({
      where:  { id: parseInt(id) },
      select: { webflow_item_id: true, webflow_sync_status: true, webflow_synced_at: true, webflow_sync_error: true },
    });
    return res.json({ synced: true, ...updated });
  } catch (err) {
    console.error("[webflowSyncExpert]", err);
    return res.status(500).json({ error: err.message || "Webflow sync failed" });
  }
}

async function webflowSyncAll(req, res) {
  try {
    const experts = await prisma.expert.findMany({
      where:   { status: "APPROVED" },
      select:  { id: true },
      orderBy: { id: "asc" },
    });

    // Kick off syncs in small batches with a pause between them to stay under Webflow's rate
    // limit — each expert sync can itself fan out into several API calls (reference lookups,
    // item publish), so even a small batch size bursts more requests than it looks like.
    const BATCH_SIZE = 2;
    const BATCH_PAUSE_MS = 1000;

    let ok = 0, failed = 0;
    for (let i = 0; i < experts.length; i += BATCH_SIZE) {
      const batch = experts.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(e =>
          webflowService.syncExpert(e.id)
            .then(() => webflowService.syncExpertServices(e.id))
            .then(() => { ok++; })
            .catch(() => { failed++; }),
        ),
      );
      if (i + BATCH_SIZE < experts.length) await webflowService.sleep(BATCH_PAUSE_MS);
    }

    return res.json({ synced: ok, failed, total: experts.length });
  } catch (err) {
    console.error("[webflowSyncAll]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Webflow sync health (dead-letter queue) ──────────────────────────────────

async function listWebflowSyncFailures(req, res) {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
    const skip = (page - 1) * limit;
    const { status, entityType } = req.query;

    const where = {};
    where.status = status === "all" ? undefined : (status || "PENDING_RETRY");
    if (entityType === "expert" || entityType === "service") {
      where.entity_type = entityType;
    }

    const [failures, total] = await Promise.all([
      prisma.webflowSyncFailure.findMany({
        where,
        orderBy: { updated_at: "desc" },
        skip,
        take: limit,
      }),
      prisma.webflowSyncFailure.count({ where }),
    ]);

    return res.json({ failures, total, page, pages: Math.ceil(total / limit) || 1 });
  } catch (err) {
    console.error("[listWebflowSyncFailures]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function retryWebflowSyncFailure(req, res) {
  const { id } = req.params;
  try {
    const failure = await prisma.webflowSyncFailure.findUnique({ where: { id: parseInt(id) } });
    if (!failure) return res.status(404).json({ error: "Sync failure not found" });

    let synced = true;
    try {
      await webflowService.retryDeadLetter(failure);
    } catch (err) {
      synced = false;
    }

    const updated = await prisma.webflowSyncFailure.findUnique({ where: { id: parseInt(id) } });
    return res.json({ synced, failure: updated });
  } catch (err) {
    console.error("[retryWebflowSyncFailure]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

async function retryAllWebflowSyncFailures(req, res) {
  try {
    const pending = await prisma.webflowSyncFailure.findMany({
      where:  { status: "PENDING_RETRY" },
      select: { id: true, entity_type: true, entity_id: true, payload: true },
    });

    // Same batching/pause as webflowSyncAll — see comment there.
    const BATCH_SIZE = 2;
    const BATCH_PAUSE_MS = 1000;

    let ok = 0, failed = 0;
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(f =>
          webflowService.retryDeadLetter(f).then(() => { ok++; }).catch(() => { failed++; }),
        ),
      );
      if (i + BATCH_SIZE < pending.length) await webflowService.sleep(BATCH_PAUSE_MS);
    }

    return res.json({ synced: ok, failed, total: pending.length });
  } catch (err) {
    console.error("[retryAllWebflowSyncFailures]", err);
    return res.status(500).json({ error: "Server error" });
  }
}

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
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
};
