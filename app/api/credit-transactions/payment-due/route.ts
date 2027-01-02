import { prisma } from "@/lib/prisma";
import { requireWorkspaceAccess } from "@/lib/workspace-auth";
import { parseJsonBody, runSecureApiRoute } from "@/lib/api-security";
import { NextResponse } from "next/server";
import { z } from "zod";

const UpdatePaymentDueSchema = z.object({
  cardId: z.string().optional(),
  statementMonth: z.number().int().min(1).max(12),
  statementYear: z.number().int().min(2020).max(2100),
  paymentDueDate: z.iso.datetime().nullable(),
});

const PaymentDueMonthsQuerySchema = z.object({
  cardId: z.string().min(1).optional(),
  year: z.coerce.number().int().min(2020).max(2100),
});

export async function GET(request: Request) {
  return runSecureApiRoute(request, { errorMessage: "Failed to load payment due months" }, async () => {
    const { workspaceId } = await requireWorkspaceAccess();
    const { searchParams } = new URL(request.url);
    const parsed = PaymentDueMonthsQuerySchema.safeParse({
      cardId: searchParams.get("cardId") || undefined,
      year: searchParams.get("year"),
    });

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid query", details: z.flattenError(parsed.error) },
        { status: 400 },
      );
    }

    const { cardId, year } = parsed.data;
    const cardWhere = {
      workspaceId,
      ...(cardId && cardId !== "all" ? { creditCardId: cardId } : {}),
    };
    const where = { ...cardWhere, statementYear: year };

    const [balances, dueDates, years] = await Promise.all([
      prisma.creditCardTransaction.groupBy({
        by: ["creditCardId", "statementMonth"],
        where,
        _sum: { amountCents: true },
      }),
      prisma.creditCardTransaction.groupBy({
        by: ["creditCardId", "statementMonth"],
        where: {
          ...where,
          amountCents: { gt: 0 },
        },
        _min: { paymentDueDate: true },
      }),
      prisma.creditCardTransaction.groupBy({
        by: ["statementYear"],
        where: cardWhere,
        orderBy: { statementYear: "desc" },
      }),
    ]);

    const balanceByStatement = new Map(
      balances.map((entry) => [
        `${entry.creditCardId}:${entry.statementMonth}`,
        entry._sum.amountCents ?? 0,
      ]),
    );
    const earliestDueDateByMonth = new Map<number, Date>();

    for (const entry of dueDates) {
      const balance = balanceByStatement.get(`${entry.creditCardId}:${entry.statementMonth}`) ?? 0;
      const dueDate = entry._min.paymentDueDate;
      if (balance <= 0 || !dueDate) continue;

      const current = earliestDueDateByMonth.get(entry.statementMonth);
      if (!current || dueDate.getTime() < current.getTime()) {
        earliestDueDateByMonth.set(entry.statementMonth, dueDate);
      }
    }

    return NextResponse.json({
      availableYears: years.map((entry) => entry.statementYear),
      availableMonths: [...new Set(balances.map((entry) => entry.statementMonth))].sort((a, b) => a - b),
      months: Array.from(earliestDueDateByMonth.entries())
        .sort(([monthA], [monthB]) => monthA - monthB)
        .map(([statementMonth, paymentDueDate]) => ({
          statementMonth,
          paymentDueDate: paymentDueDate.toISOString(),
        })),
    });
  });
}

export async function PATCH(request: Request) {
  return runSecureApiRoute(request, { mutation: true, errorMessage: "Failed to update payment due date" }, async () => {
    const { workspaceId } = await requireWorkspaceAccess(null, "EDITOR");
    const parsed = UpdatePaymentDueSchema.safeParse(await parseJsonBody(request, z.unknown()));

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid data", details: z.flattenError(parsed.error) },
        { status: 400 },
      );
    }

    const { cardId, statementMonth, statementYear, paymentDueDate } = parsed.data;

    if (cardId) {
      const card = await prisma.creditCardAccount.findFirst({
        where: { id: cardId, workspaceId },
        select: { id: true },
      });
      if (!card) {
        return NextResponse.json({ error: "Credit card not found" }, { status: 404 });
      }
    }

    const result = await prisma.creditCardTransaction.updateMany({
      where: {
        workspaceId,
        statementMonth,
        statementYear,
        ...(cardId ? { creditCardId: cardId } : {}),
      },
      data: {
        paymentDueDate: paymentDueDate ? new Date(paymentDueDate) : null,
      },
    });

    return NextResponse.json({ ok: true, updatedCount: result.count });
  });
}
