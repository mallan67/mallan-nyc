// /api/crm/market-report — Current Cotality Market Report Builder
// POST: Generate a new market report
// GET: List previously generated reports (future: store in DB)
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAgentOrBroker, isAuthError } from "@/lib/auth";
import { generateMarketReport, MARKET_REPORT_PROPERTY_TYPES } from "@/lib/market-report/generator";

export const maxDuration = 60; // Bounded Cotality lookups

export async function POST(req: NextRequest) {
  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;

  try {
    const body = await req.json();
    const {
      report_type = "both",
      property_types = [],
      borough,
      neighborhoods,
      period,
    } = body;

    if (!["sale", "rent", "both"].includes(report_type)) {
      return NextResponse.json(
        { error: "report_type must be sale, rent, or both" },
        { status: 400 }
      );
    }

    if (!Array.isArray(property_types) || property_types.some((pt: unknown) => typeof pt !== "string" || !MARKET_REPORT_PROPERTY_TYPES.includes(pt))) {
      return NextResponse.json({ error: "Choose a supported property type for this market report" }, { status: 400 });
    }

    const report = await generateMarketReport({
      report_type,
      property_types,
      borough: borough || undefined,
      neighborhoods: neighborhoods || undefined,
      period: period || undefined,
    });

    // Preserve auditable response hashes and provenance, without raw listing data or external prompts.
    await prisma.auditEvent
      .create({
        data: {
          action: "market_report_generated",
          entity_type: "market_report",
          // Use the report's generated_at timestamp as a stable key for
          // the row (no DB persistence of the report itself yet).
          entity_id: report.generated_at,
          user_type: auth.userType,
          user_id: auth.userId,
          changes: {
            report_type,
            property_types,
            borough: borough || null,
            neighborhoods: neighborhoods || null,
            period: report.period,
            total_listings: report.total_listings,
            generation_method: report.generation_method,
            ai_meta: {
              ...report.ai_meta,
            },
          },
        },
      })
      .catch((err) => {
        // Non-fatal — audit failure should not block the response. Log
        // a category and continue.
        const cat = err instanceof Error ? "audit_write" : "unknown";
        console.error(`[market-report] audit write failed | category=${cat}`);
      });

    return NextResponse.json({ report });
  } catch (e: unknown) {
    if (
      typeof e === "object" &&
      e !== null &&
      (e as { code?: string }).code === "MARKET_REPORT_DATA_UNAVAILABLE"
    ) {
      console.error("[market-report] source data unavailable | category=data_unavailable");
      return NextResponse.json(
        {
          error: "Market report source data is unavailable. No market narrative was generated.",
          code: "data_unavailable",
          data_failed: true,
          ai_failed: false,
        },
        { status: 503 },
      );
    }

    // Redact raw error per Codex Risk P0 pattern.
    const cat = e instanceof Error
      ? (e.message.toLowerCase().includes("rate") ? "rate_limited"
        : e.message.toLowerCase().includes("auth") ? "auth_failed"
        : e.message.toLowerCase().includes("timeout") ? "timeout"
        : "other")
      : "unknown";
    console.error(`[market-report] generation error | category=${cat}`);
    return NextResponse.json(
      { error: "Market report generation failed. Please try again." },
      { status: 500 },
    );
  }
}
