"use client";

import { apiFetch as fetchJson } from "@/lib/api/client";
import { useWorkspaceId } from "@/components/workspace-provider";
import { buildWorkspacePath } from "@/lib/workspace-entry";

import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { normalizeCurrency } from "@/lib/currency";
import { useMoneyFormat } from "@/lib/use-money-format";
import { MarkdownEditor } from "@/components/markdown-editor";
import { NumericCalculatorInput } from "@/components/numeric-calculator-input";
import { ChangeEvent, SubmitEvent, Fragment, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { getBankLogoUrl, getSingaporeBankByName } from "@/lib/singapore-banks";
import { EmptyState } from "@/components/ui-skeleton";
import { CreditTransactionsTableRowsSkeleton } from "@/components/skeletons/CreditTransactionsSkeleton";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { useSearchParams } from "next/navigation";
import { useSessionState } from "@/lib/use-session-state";
import { getMotionSafeScrollBehavior } from "@/lib/motion";
import { ModalCloseButton } from "@/components/ui/modal-close-button";
import type {
  SmartReviewResponse,
  SmartReviewRuleDraft,
  SmartReviewSuggestion,
} from "@/lib/ai/smart-review-types";
import { ArrowLeft, ArrowRight, Check, ChevronDown, PencilLine, Plus, RefreshCw, Sparkles, X } from "lucide-react";
import { queryKeys } from "@/lib/query-keys";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/controls";
import { Dialog } from "@/components/ui/dialog";
import { CreditTransactionSummary as CreditTransactionSummaryView } from "@/components/credit-transactions/credit-transaction-summary";
import { bankAccountsQueryOptions } from "@/lib/accounts";
import { useUrlFilterSync } from "@/lib/use-url-filter-sync";
import {
  parseCreditStatementYears, getCreditStatementYearScope, getCreditYearUrlFilters,
  getAvailableCreditYears, toggleCreditStatementYear, getCreditYearLabel, matchesCreditStatementPeriod,
} from "@/lib/credit-statement-years";
import { MutationErrorSummary } from "@/components/ui/mutation-error-summary";

import {
  MONTHS, EMPTY_CREDIT_TRANSACTION_SUMMARY, getAmountToneClass, formatDate, getDateGroupDetails,
  toDateInputValue, toMonthEndDateInputValue, getPaymentDueTone, getPaymentDuePresentation,
  parseCreditPeriodFilter, getStatementPeriodOptions, getStatementPeriodKey, getCardStatementSchedule, matchesCardStatementSchedule, getStatementPeriodPresentation, STATEMENT_YEARS,
  type StatementPeriodOption, describeCreditCard, getPaymentDueUpdateMessage,
  getSmartReviewConfidenceLabel, getSmartReviewProposal, describeSmartReviewEffect,
  type CreditCard, type CreditCardTransaction, type CardCount, type CreditTransactionsQueryData,
  type CreditCardPaymentResponse, type PaymentDueMonthsResponse, type AppContext, type Budget,
} from "@/lib/credit-transaction-view";

const CREDIT_TX_MONTH_COOKIE = "nest_credit_tx_month";
const CREDIT_TX_YEARS_COOKIE = "nest_credit_tx_years";
const CREDIT_TX_CARD_COOKIE = "nest_credit_tx_card";
const ALL_STATEMENTS_LABEL = "All months";

function focusPickerTrigger(container: HTMLElement | null) {
  container?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.focus();
}

function readCookie(name: string) {
  if (typeof document === "undefined") return null;
  const entry = document.cookie
    .split("; ")
    .find((part) => part.startsWith(`${name}=`));
  return entry ? decodeURIComponent(entry.split("=").slice(1).join("=")) : null;
}

function writeCookie(name: string, value: string) {
  if (typeof document === "undefined") return;
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=31536000; samesite=lax`;
}

function scrollSelectedFilterIntoView(container: HTMLDivElement | null, selectedElement: HTMLElement | null) {
  if (!container || !selectedElement) return;

  const targetLeft =
    selectedElement.offsetLeft - (container.clientWidth - selectedElement.offsetWidth) / 2;
  container.scrollTo({
    left: Math.max(0, targetLeft),
    behavior: getMotionSafeScrollBehavior(),
  });
}

export function CreditTransactionsPage({ initialCards }: Readonly<{ initialCards: CreditCard[] }>) {
  const routeWorkspaceId = useWorkspaceId();
  const searchParams = useSearchParams();
  const creditTransactionsUrlKey = searchParams.toString();
  const queryClient = useQueryClient();
  const { confirm } = useConfirmDialog();
  const sortedCards = useMemo(() => {
    const list = [...initialCards];
    list.sort((a, b) => {
      const bankA = (a.bankName || "ZZZ").toLowerCase();
      const bankB = (b.bankName || "ZZZ").toLowerCase();
      const byBank = bankA.localeCompare(bankB);
      if (byBank !== 0) return byBank;
      return a.cardName.localeCompare(b.cardName);
    });
    return list;
  }, [initialCards]);
  const [selectedCardId, setSelectedCardId] = useState<string>("all");
  const [selectedMonth, setSelectedMonth] = useState<number>(new Date().getMonth());
  const [selectedYear, setSelectedYear] = useState<number>(new Date().getFullYear());
  const [selectedYears, setSelectedYears] = useState<number[]>([new Date().getFullYear()]);
  const yearScope = getCreditStatementYearScope(selectedYears, selectedYear, selectedMonth);
  const [showUnaccountedOnly, setShowUnaccountedOnly] = useSessionState("nest:view:credit-transactions:unaccounted", false);
  const { key: selectedPeriodKey, label: selectedPeriodLabel } = getStatementPeriodPresentation(selectedYear, selectedMonth);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingTransactionId, setEditingTransactionId] = useState<string | null>(null);
  const [editingUpdatedAt, setEditingUpdatedAt] = useState<string | null>(null);
  const [isAccountingModalOpen, setIsAccountingModalOpen] = useState(false);
  const [isReceivableModalOpen, setIsReceivableModalOpen] = useState(false);
  const [accountingTarget, setAccountingTarget] = useState<CreditCardTransaction | null>(null);
  const [receivableTarget, setReceivableTarget] = useState<CreditCardTransaction | null>(null);
  const [failedLogos, setFailedLogos] = useState<Record<string, boolean>>({});
  const [importMessage, setImportMessage] = useState("");
  const [paymentDueMessage, setPaymentDueMessage] = useState("");
  const [importProgress, setImportProgress] = useState(0);
  const maybankFileInputRef = useRef<HTMLInputElement | null>(null);
  const paymentDueInputRef = useRef<HTMLInputElement | null>(null);
  const [deductAccountId, setDeductAccountId] = useState("");
  const [deductBudgetId, setDeductBudgetId] = useState("");
  const [deductDestinationAccountId, setDeductDestinationAccountId] = useState("");
  const [deductDestinationBudgetId, setDeductDestinationBudgetId] = useState("");
  const [receivableDate, setReceivableDate] = useState("");
  const [receivableTxnDate, setReceivableTxnDate] = useState("");
  const [receivableAmount, setReceivableAmount] = useState("");
  const [receivableTitle, setReceivableTitle] = useState("");
  const [receivableNotes, setReceivableNotes] = useState("");
  const [useCrossWorkspaceReceivableSource, setUseCrossWorkspaceReceivableSource] = useState(false);
  const [receivableSourceWorkspaceId, setReceivableSourceWorkspaceId] = useState("");
  const [receivableSourceAccountId, setReceivableSourceAccountId] = useState("");
  const [receivableSourceBudgetId, setReceivableSourceBudgetId] = useState("");
  const [sharedPaymentDueDate, setSharedPaymentDueDate] = useState("");
  const [deletingTransactionIds, setDeletingTransactionIds] = useState<string[]>([]);
  const cardBarRef = useRef<HTMLDivElement | null>(null);
  const monthTabsRef = useRef<HTMLDivElement | null>(null);
  const mobileCardPickerRef = useRef<HTMLDivElement | null>(null);
  const mobileMonthPickerRef = useRef<HTMLDivElement | null>(null);
  const yearPickerRef = useRef<HTMLDivElement | null>(null);
  const [isMonthTabsScrolled, setIsMonthTabsScrolled] = useState(false);
  const [canScrollCardsLeft, setCanScrollCardsLeft] = useState(false);
  const [canScrollCardsRight, setCanScrollCardsRight] = useState(false);
  const [isMobileCardPickerOpen, setIsMobileCardPickerOpen] = useState(false);
  const [isMobileMonthPickerOpen, setIsMobileMonthPickerOpen] = useState(false);
  const [isYearPickerOpen, setIsYearPickerOpen] = useState(false);
  const [mobileCardQuery, setMobileCardQuery] = useState("");
  const [isSmartReviewMode, setIsSmartReviewMode] = useSessionState("nest:view:credit-transactions:smart-review", false);
  const [dismissedSmartReviewIds, setDismissedSmartReviewIds] = useState<string[]>([]);
  const [suggestedRulePrompt, setSuggestedRulePrompt] = useState<SmartReviewRuleDraft | null>(null);

  // Form state
  const [formCardId, setFormCardId] = useState("");
  const [formDate, setFormDate] = useState("");
  const [formPaymentDue, setFormPaymentDue] = useState("");
  const [formStatementMonth, setFormStatementMonth] = useState("");
  const [formStatementYear, setFormStatementYear] = useState("");
  const formCard = sortedCards.find((card) => card.id === formCardId);
  const formSchedule = getCardStatementSchedule(formCard, formDate);
  const matchesCardSchedule = matchesCardStatementSchedule(formSchedule, formStatementMonth, formStatementYear, formPaymentDue);
  const [formSubject, setFormSubject] = useState("");
  const [formAmount, setFormAmount] = useState("");
  const [hydratedFiltersUrlKey, setHydratedFiltersUrlKey] = useState<string | null>(null);
  const filtersReady = hydratedFiltersUrlKey === creditTransactionsUrlKey;

  useEffect(() => {
    const queryCardId = searchParams.get("cardId");
    const queryMonth = searchParams.get("month");
    const queryYear = searchParams.get("year");
    const queryYears = searchParams.get("years");
    const queryUnaccounted = searchParams.get("unaccounted");
    const savedPeriod = readCookie(CREDIT_TX_MONTH_COOKIE);
    const savedCard = readCookie(CREDIT_TX_CARD_COOKIE);

    const period = parseCreditPeriodFilter(queryMonth, queryYear, savedPeriod);
    if (period.month !== undefined) setSelectedMonth(period.month);
    const years = parseCreditStatementYears(queryYears)
      ?? parseCreditStatementYears(queryYear)
      ?? parseCreditStatementYears(readCookie(CREDIT_TX_YEARS_COOKIE))
      ?? [period.year ?? new Date().getFullYear()];
    setSelectedYears(years);
    setSelectedYear(period.year ?? years[0]);

    if (queryCardId) {
      setSelectedCardId(queryCardId);
    } else if (savedCard) {
      setSelectedCardId(savedCard);
    }

    if (queryUnaccounted !== null) {
      setShowUnaccountedOnly(queryUnaccounted === "1" || queryUnaccounted === "true");
    }

    setHydratedFiltersUrlKey(creditTransactionsUrlKey);
  }, [creditTransactionsUrlKey, searchParams]);

  useUrlFilterSync({
    cardId: selectedCardId,
    month: selectedMonth >= 0 ? selectedMonth + 1 : "all",
    ...getCreditYearUrlFilters(selectedYears, selectedYear, selectedMonth),
    unaccounted: showUnaccountedOnly ? "1" : "0",
  }, filtersReady);

  useEffect(() => {
    if (!filtersReady) return;
    writeCookie(CREDIT_TX_MONTH_COOKIE, selectedPeriodKey ?? `${selectedYear}-all`);
    writeCookie(CREDIT_TX_YEARS_COOKIE, selectedYears.join(","));
  }, [filtersReady, selectedPeriodKey, selectedYear, selectedYears]);

  useEffect(() => {
    if (!isMobileCardPickerOpen && !isMobileMonthPickerOpen && !isYearPickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !mobileCardPickerRef.current?.contains(event.target)) {
        setIsMobileCardPickerOpen(false);
        setMobileCardQuery("");
      }
      if (event.target instanceof Node && !mobileMonthPickerRef.current?.contains(event.target)) {
        setIsMobileMonthPickerOpen(false);
      }
      if (event.target instanceof Node && !yearPickerRef.current?.contains(event.target)) {
        setIsYearPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isMobileCardPickerOpen) focusPickerTrigger(mobileCardPickerRef.current);
        if (isMobileMonthPickerOpen) focusPickerTrigger(mobileMonthPickerRef.current);
        if (isYearPickerOpen) focusPickerTrigger(yearPickerRef.current);
        setIsYearPickerOpen(false);
        setIsMobileCardPickerOpen(false);
        setIsMobileMonthPickerOpen(false);
        setMobileCardQuery("");
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isMobileCardPickerOpen, isMobileMonthPickerOpen, isYearPickerOpen]);

  useEffect(() => {
    const element = cardBarRef.current;
    if (!element) return;
    const update = () => {
      const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth);
      setCanScrollCardsLeft(element.scrollLeft > 2);
      setCanScrollCardsRight(element.scrollLeft < maxScrollLeft - 2);
    };
    const resizeObserver = new ResizeObserver(update);
    update();
    element.addEventListener("scroll", update, { passive: true });
    resizeObserver.observe(element);
    Array.from(element.children).forEach((child) => resizeObserver.observe(child));
    return () => {
      element.removeEventListener("scroll", update);
      resizeObserver.disconnect();
    };
  }, [sortedCards]);

  useEffect(() => {
    const element = monthTabsRef.current;
    if (!element) return;
    const update = () => setIsMonthTabsScrolled(element.scrollLeft > 8);
    update();
    element.addEventListener("scroll", update, { passive: true });
    return () => element.removeEventListener("scroll", update);
  }, []);

  useEffect(() => {
    if (selectedCardId === "all") return;
    const container = cardBarRef.current;
    const selectedChip = container?.querySelector<HTMLButtonElement>(`[data-card-id="${CSS.escape(selectedCardId)}"]`);
    scrollSelectedFilterIntoView(container ?? null, selectedChip ?? null);
  }, [selectedCardId, sortedCards]);

  useEffect(() => {
    if (!filtersReady) return;
    if (selectedCardId !== "all" && !sortedCards.some((card) => card.id === selectedCardId)) {
      setSelectedCardId("all");
      return;
    }
    writeCookie(CREDIT_TX_CARD_COOKIE, selectedCardId);
  }, [filtersReady, selectedCardId, sortedCards]);

  useEffect(() => {
    const tabs = Array.from(monthTabsRef.current?.querySelectorAll<HTMLButtonElement>("[data-period]") ?? []);
    // With every statement shown, rest on the newest months rather than the oldest.
    const activeMonthTab = tabs.find((tab) => tab.dataset.period === selectedPeriodKey) ?? tabs.at(-1);
    requestAnimationFrame(() => scrollSelectedFilterIntoView(monthTabsRef.current, activeMonthTab ?? null));
  }, [selectedPeriodKey]);

  const context = useQuery({
    queryKey: queryKeys.key(["app-context", routeWorkspaceId]),
    queryFn: () => fetchJson<AppContext>("/api/context"),
  });
  const baseCurrency = normalizeCurrency(context.data?.baseCurrency);
  const { format: formatCurrency } = useMoneyFormat(baseCurrency);
  const defaultReceivableAccountId = context.data?.defaultAccountId ?? null;
  const defaultReceivableBudgetId = context.data?.defaultBudgetId ?? null;

  const bankAccounts = useQuery(bankAccountsQueryOptions(context.data?.workspaceId));

  const budgets = useQuery({
    queryKey: queryKeys.key(["budgets", context.data?.workspaceId]),
    queryFn: () => fetchJson<Budget[]>(`/api/budgets?workspaceId=${context.data?.workspaceId}`),
    enabled: Boolean(context.data?.workspaceId),
  });

  const receivableSourceAccounts = useQuery({
    ...bankAccountsQueryOptions(receivableSourceWorkspaceId),
    enabled: useCrossWorkspaceReceivableSource && Boolean(receivableSourceWorkspaceId),
  });

  const receivableSourceBudgets = useQuery({
    queryKey: queryKeys.key(["budgets", receivableSourceWorkspaceId]),
    queryFn: () => fetchJson<Budget[]>(`/api/budgets?workspaceId=${receivableSourceWorkspaceId}`),
    enabled: useCrossWorkspaceReceivableSource && Boolean(receivableSourceWorkspaceId),
  });

  const receivablesSummary = useQuery({
    queryKey: queryKeys.key(["receivables-summary", context.data?.workspaceId]),
    queryFn: () =>
      fetchJson<{ totalCents: number }>(`/api/receivables/summary?workspaceId=${context.data?.workspaceId}`),
    enabled: Boolean(context.data?.workspaceId),
  });

  const defaultReceivableSubaccount = useMemo(() => {
    if (!defaultReceivableBudgetId || !budgets.data) return null;
    return budgets.data.find((budget) => budget.id === defaultReceivableBudgetId) ?? null;
  }, [budgets.data, defaultReceivableBudgetId]);
  const defaultSubaccountBalance = defaultReceivableSubaccount?.availableCents ?? 0;
  const creditTransactionsKeyPrefix = ["credit-transactions", context.data?.workspaceId] as const;
  const paymentDueMonthsKeyPrefix = ["credit-transaction-payment-due-months", context.data?.workspaceId] as const;
  const currentCreditTransactionsKey = [
    "credit-transactions",
    context.data?.workspaceId,
    selectedCardId,
    yearScope,
    selectedMonth,
  ] as const;

  const invalidateCreditTransactionDependencies = () => {
    void queryClient.invalidateQueries({ queryKey: creditTransactionsKeyPrefix, refetchType: "active" });
    void queryClient.invalidateQueries({ queryKey: paymentDueMonthsKeyPrefix, refetchType: "active" });
    void queryClient.invalidateQueries({ queryKey: queryKeys.key(["dashboard-summary"]), refetchType: "active" });
  };

  const invalidateCreditAccountingDependencies = () => {
    invalidateCreditTransactionDependencies();
    void queryClient.invalidateQueries({ queryKey: queryKeys.key(["transactions"]), refetchType: "active" });
    void queryClient.invalidateQueries({ queryKey: queryKeys.key(["receivables"]), refetchType: "active" });
    void queryClient.invalidateQueries({ queryKey: queryKeys.key(["budgets"]), refetchType: "active" });
    void queryClient.invalidateQueries({ queryKey: queryKeys.key(["bank-accounts"]), refetchType: "active" });
    void queryClient.invalidateQueries({ queryKey: queryKeys.key(["receivables-summary"]), refetchType: "active" });
  };

  const loadStatementMonths = (year: number) =>
    fetchJson<PaymentDueMonthsResponse>(`/api/credit-transactions/payment-due?${new URLSearchParams({
      cardId: selectedCardId,
      year: String(year),
    }).toString()}`);
  const primaryYear = selectedYears[0];
  const paymentDueMonths = useQuery({
    queryKey: queryKeys.key([...paymentDueMonthsKeyPrefix, selectedCardId, primaryYear, "period-availability"]),
    queryFn: () => loadStatementMonths(primaryYear),
    enabled: filtersReady && Boolean(context.data?.workspaceId) && sortedCards.length > 0,
    placeholderData: (previousData, previousQuery) => {
      if (previousQuery?.queryKey[1] !== context.data?.workspaceId || previousQuery?.queryKey[2] !== selectedCardId) return undefined;
      return { availableYears: previousData?.availableYears ?? [], availableMonths: [], months: [] };
    },
    refetchInterval: 5 * 60 * 1000,
  });
  const additionalPaymentDueMonths = useQueries({
    queries: selectedYears.slice(1).map((year) => ({
      queryKey: queryKeys.key([...paymentDueMonthsKeyPrefix, selectedCardId, year, "period-availability"]),
      queryFn: () => loadStatementMonths(year),
      enabled: filtersReady && Boolean(context.data?.workspaceId) && sortedCards.length > 0,
      refetchInterval: 5 * 60 * 1000,
    })),
  });
  const statementYearOptions = paymentDueMonths.data?.availableYears ?? [];
  const periodResponses = [paymentDueMonths, ...additionalPaymentDueMonths];
  const periodOptions = periodResponses.flatMap((query, index) =>
    getStatementPeriodOptions(selectedYears[index], query.data?.availableMonths ?? []),
  ).sort((a, b) => a.year - b.year || a.month - b.month);
  const selectedYearsKey = selectedYears.join(",");
  useEffect(() => {
    if (!filtersReady || !paymentDueMonths.data || paymentDueMonths.isPlaceholderData) return;
    const nextYears = getAvailableCreditYears(selectedYears, paymentDueMonths.data.availableYears);
    if (nextYears.join(",") !== selectedYearsKey) {
      setSelectedYears(nextYears);
      setSelectedYear(nextYears[0]);
      setSelectedMonth(-1);
    }
  }, [filtersReady, paymentDueMonths.data, paymentDueMonths.isPlaceholderData, selectedYears, selectedYearsKey]);
  const periodsReady = periodResponses.every((query) => query.isSuccess && !query.isPlaceholderData);
  const availablePeriodKeys = periodOptions.map((period) => period.key).join(",");
  useEffect(() => {
    if (!periodsReady || selectedPeriodKey === null) return;
    if (!availablePeriodKeys.split(",").includes(selectedPeriodKey)) setSelectedMonth(-1);
  }, [periodsReady, availablePeriodKeys, selectedPeriodKey]);

  const paymentDueDateByPeriod = new Map(periodResponses.flatMap((query, index) =>
    (query.data?.months ?? []).map((entry) =>
      [getStatementPeriodKey(selectedYears[index], entry.statementMonth - 1), entry.paymentDueDate] as const),
  ));
  const selectedMonthPaymentDueDate = paymentDueDateByPeriod.get(selectedPeriodKey ?? "");
  const selectedMonthPaymentDueTone = selectedMonthPaymentDueDate
    ? getPaymentDueTone(selectedMonthPaymentDueDate)
    : "";

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: currentCreditTransactionsKey,
    queryFn: () =>
      fetchJson<CreditTransactionsQueryData>(`/api/credit-transactions?${new URLSearchParams({
        cardId: selectedCardId,
        ...(Array.isArray(yearScope) ? { years: yearScope.join(",") } : { year: String(yearScope) }),
        ...(selectedMonth >= 0 ? { month: String(selectedMonth + 1) } : {}),
      }).toString()}`),
    enabled: filtersReady && Boolean(context.data?.workspaceId) && sortedCards.length > 0,
    refetchInterval: 5 * 60 * 1000,
  });

  const matchesCreditTransactionsFilter = (
    tx: CreditCardTransaction,
    cardId: string,
    year: number | number[],
    month: number,
  ) => {
    if (cardId !== "all" && tx.creditCardId !== cardId) return false;
    return matchesCreditStatementPeriod(tx, year, month);
  };

  const getCachedCreditTransaction = (id: string) => {
    const cached = queryClient.getQueriesData<CreditTransactionsQueryData>({ queryKey: creditTransactionsKeyPrefix });
    for (const [, value] of cached) {
      const found = value?.transactions.find((tx) => tx.id === id);
      if (found) return found;
    }
    return null;
  };

  const updateCardCounts = (
    cardCounts: CardCount[],
    previousTx: CreditCardTransaction | null,
    nextTx: CreditCardTransaction | null,
    year: number | number[],
    month: number,
  ) => {
    const shouldCount = (tx: CreditCardTransaction | null): tx is CreditCardTransaction =>
      Boolean(tx && !tx.isAllocated && matchesCreditStatementPeriod(tx, year, month));
    const nextCounts = new Map(cardCounts.map((entry) => [entry.creditCardId, entry._count.id]));
    if (shouldCount(previousTx)) {
      nextCounts.set(previousTx.creditCardId, Math.max(0, (nextCounts.get(previousTx.creditCardId) ?? 0) - 1));
    }
    if (shouldCount(nextTx)) {
      nextCounts.set(nextTx.creditCardId, (nextCounts.get(nextTx.creditCardId) ?? 0) + 1);
    }
    return Array.from(nextCounts.entries()).map(([creditCardId, count]) => ({
      creditCardId,
      _count: { id: count },
    }));
  };

  const syncCreditTransactionCaches = ({
    previousTx,
    nextTx,
  }: {
    previousTx: CreditCardTransaction | null;
    nextTx: CreditCardTransaction | null;
  }) => {
    const cached = queryClient.getQueriesData<CreditTransactionsQueryData>({ queryKey: creditTransactionsKeyPrefix });
    for (const [queryKey, value] of cached) {
      if (!value) continue;
      const [, , cardId, year, month] = queryKey as [string, string | null | undefined, string, number | number[], number];
      const withoutPrevious = previousTx ? value.transactions.filter((tx) => tx.id !== previousTx.id) : value.transactions;
      const shouldIncludeNext =
        nextTx && matchesCreditTransactionsFilter(nextTx, cardId, year, month);
      const nextTransactions = shouldIncludeNext
        ? [...withoutPrevious, nextTx].sort(
          (a, b) => new Date(b.transactionDate).getTime() - new Date(a.transactionDate).getTime(),
        )
        : withoutPrevious;
      queryClient.setQueryData<CreditTransactionsQueryData>(queryKey, {
        ...value,
        transactions: nextTransactions,
        cardCounts: updateCardCounts(value.cardCounts, previousTx, nextTx, year, month),
      });
    }
  };

  const transactions = data?.transactions || [];
  const cardCounts = data?.cardCounts || [];
  const transactionSummary = data?.summary ?? EMPTY_CREDIT_TRANSACTION_SUMMARY;
  const unaccountedCardCountTotal = useMemo(
    () => cardCounts.reduce((sum, entry) => sum + entry._count.id, 0),
    [cardCounts],
  );
  const selectedCard = useMemo(
    () => sortedCards.find((card) => card.id === selectedCardId) ?? null,
    [selectedCardId, sortedCards],
  );
  const unaccountedTransactionCount = selectedCardId === "all"
    ? unaccountedCardCountTotal
    : cardCounts.find((entry) => entry.creditCardId === selectedCardId)?._count.id ?? 0;
  const selectedCardBank = getSingaporeBankByName(selectedCard?.bankName);
  const selectedCardLogo = getBankLogoUrl(selectedCardBank);
  const mobileCardOptions = useMemo(() => {
    const query = mobileCardQuery.trim().toLowerCase();
    if (!query) return sortedCards;
    return sortedCards.filter((card) =>
      [card.cardName, card.bankName, card.last4Digit]
        .filter(Boolean)
        .some((value) => value!.toLowerCase().includes(query)),
    );
  }, [mobileCardQuery, sortedCards]);
  const canImportMaybankCsv = selectedCardBank?.code === "MAYBANK";

  useEffect(() => {
    if (!data || unaccountedTransactionCount > 0 || !showUnaccountedOnly) return;
    setShowUnaccountedOnly(false);
  }, [data, setShowUnaccountedOnly, showUnaccountedOnly, unaccountedTransactionCount]);

  const filteredTransactions = useMemo(() => {
    if (!showUnaccountedOnly) return transactions;
    return transactions.filter((t) => !t.isAllocated);
  }, [transactions, showUnaccountedOnly]);

  const smartReviewTransactionIds = useMemo(
    () => filteredTransactions.filter((transaction) => !transaction.isAllocated).map((transaction) => transaction.id).slice(0, 250),
    [filteredTransactions],
  );
  const smartReview = useQuery({
    queryKey: queryKeys.key([
      "smart-review",
      context.data?.workspaceId,
      selectedCardId,
      selectedYear,
      selectedMonth,
      showUnaccountedOnly,
      smartReviewTransactionIds.join(","),
    ]),
    queryFn: () => fetchJson<SmartReviewResponse>("/api/ai/smart-review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transactionIds: smartReviewTransactionIds }),
    }),
    enabled: isSmartReviewMode && smartReviewTransactionIds.length > 0,
    staleTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const smartReviewByTransactionId = useMemo(
    () => new Map((smartReview.data?.suggestions ?? []).map((suggestion) => [suggestion.transactionId, suggestion])),
    [smartReview.data?.suggestions],
  );
  const smartReviewCounts = useMemo(() => {
    const values = (smartReview.data?.suggestions ?? []).filter(
      (suggestion) => !dismissedSmartReviewIds.includes(suggestion.transactionId),
    );
    return {
      remaining: values.length,
      strong: values.filter((suggestion) => suggestion.confidence === "STRONG_MATCH").length,
      needsReview: values.filter((suggestion) => suggestion.confidence === "NEEDS_REVIEW").length,
      needsChoice: values.filter((suggestion) => suggestion.confidence === "NO_RELIABLE_MATCH").length,
    };
  }, [dismissedSmartReviewIds, smartReview.data?.suggestions]);
  const smartReviewSummary = useMemo(() => {
    if (smartReviewCounts.remaining === 0) {
      return (smartReview.data?.suggestions.length ?? 0) > 0
        ? "All suggestions dismissed."
        : "You’re all caught up.";
    }
    const parts: string[] = [];
    if (smartReviewCounts.strong) parts.push(`${smartReviewCounts.strong} ready to approve`);
    if (smartReviewCounts.needsReview) {
      parts.push(`${smartReviewCounts.needsReview} ${smartReviewCounts.needsReview === 1 ? "needs" : "need"} a closer look`);
    }
    if (smartReviewCounts.needsChoice) {
      parts.push(`${smartReviewCounts.needsChoice} ${smartReviewCounts.needsChoice === 1 ? "needs" : "need"} a category`);
    }
    return parts.join(" · ");
  }, [smartReview.data?.suggestions.length, smartReviewCounts]);

  useEffect(() => {
    setDismissedSmartReviewIds([]);
  }, [smartReview.data?.generatedAt]);

  const transactionDateGroups = useMemo(() => {
    const groups: Array<{
      key: string;
      label: string;
      dateTime: string;
      transactions: CreditCardTransaction[];
    }> = [];
    const groupsByDate = new Map<string, (typeof groups)[number]>();

    filteredTransactions.forEach((transaction) => {
      const date = getDateGroupDetails(transaction.transactionDate, selectedYear);
      const existingGroup = groupsByDate.get(date.key);
      if (existingGroup) {
        existingGroup.transactions.push(transaction);
        return;
      }

      const group = { ...date, transactions: [transaction] };
      groupsByDate.set(date.key, group);
      groups.push(group);
    });

    return groups;
  }, [filteredTransactions, selectedYear]);

  const statementTotalAmountCents = transactionSummary.totalAmountCents;
  const unaccountedAmountCents = transactionSummary.unaccountedAmountCents;
  const totals = useMemo(() => {
    return { total: statementTotalAmountCents, unaccounted: unaccountedAmountCents };
  }, [statementTotalAmountCents, unaccountedAmountCents]);
  const payableAmountCents = statementTotalAmountCents;

  const totalReceivableCents = receivablesSummary.data?.totalCents ?? 0;
  const workspacesForReceivableSource = useMemo(
    () => (context.data?.workspaces ?? []).filter((workspace) => workspace.id !== context.data?.workspaceId),
    [context.data?.workspaces, context.data?.workspaceId],
  );
  const receivableBudgetsById = useMemo(
    () => new Map((receivableSourceBudgets.data ?? []).map((budget) => [budget.id, budget])),
    [receivableSourceBudgets.data],
  );
  const filteredReceivableSourceBudgets = useMemo(
    () => (receivableSourceBudgets.data ?? []).filter((budget) => budget.accountId === receivableSourceAccountId),
    [receivableSourceBudgets.data, receivableSourceAccountId],
  );
  const isBalanced = useMemo(() => {
    const expectedTotal = totalReceivableCents + defaultSubaccountBalance;
    return totals.total === expectedTotal && totals.total !== 0 && unaccountedTransactionCount === 0;
  }, [totals.total, totalReceivableCents, defaultSubaccountBalance, unaccountedTransactionCount]);
  const balanceDelta = useMemo(
    () => totalReceivableCents + defaultSubaccountBalance - totals.total,
    [totalReceivableCents, defaultSubaccountBalance, totals.total],
  );
  const balanceStatus = useMemo(() => {
    if (totals.total === 0 && totalReceivableCents === 0 && defaultSubaccountBalance === 0) return null;
    if (isBalanced) {
      return {
        label: "Perfectly balanced as all things should be",
        className: "cct-balanced-message",
      };
    }
    if (balanceDelta > 0) {
      return {
        label: `Surplus ${formatCurrency(balanceDelta)}`,
        className: "cct-balance-status cct-balance-status-surplus",
      };
    }
    if (balanceDelta === 0 && unaccountedTransactionCount > 0) {
      const transactionLabel = unaccountedTransactionCount === 1 ? "transaction" : "transactions";
      return {
        label: `Totals match — ${unaccountedTransactionCount} ${transactionLabel} still unaccounted`,
        className: "cct-balance-status cct-balance-status-pending",
      };
    }
    const deficitAmount = Math.abs(balanceDelta);
    return {
      label: `Deficit ${formatCurrency(deficitAmount)}`,
      className: "cct-balance-status cct-balance-status-deficit",
    };
  }, [
    totals.total,
    totalReceivableCents,
    defaultSubaccountBalance,
    isBalanced,
    balanceDelta,
    unaccountedTransactionCount,
    formatCurrency,
  ]);

  const earliestPaymentDueDate = transactionSummary.earliestPaymentDueDate;

  const createTransaction = useMutation({
    mutationFn: (payload: {
      creditCardId: string;
      transactionDate: string;
      paymentDueDate?: string;
      statementMonth: number;
      statementYear: number;
      amountCents: number;
      subject: string;
    }) =>
      fetchJson<CreditCardTransaction>("/api/credit-transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    onSuccess: (transaction: CreditCardTransaction) => {
      syncCreditTransactionCaches({ previousTx: null, nextTx: transaction });
      invalidateCreditTransactionDependencies();
      closeModal();
    },
  });

  const updateTransaction = useMutation({
    mutationFn: ({ id, payload }: {
      id: string;
      payload: {
        creditCardId: string;
        transactionDate: string;
        paymentDueDate?: string | null;
        statementMonth: number;
        statementYear: number;
        amountCents: number;
        subject: string;
        expectedUpdatedAt: string;
      };
    }) =>
      fetchJson<CreditCardTransaction>(`/api/credit-transactions/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    onMutate: ({ id }) => ({ previousTx: getCachedCreditTransaction(id) }),
    onSuccess: (transaction: CreditCardTransaction, _variables, context) => {
      syncCreditTransactionCaches({ previousTx: context?.previousTx ?? null, nextTx: transaction });
      invalidateCreditTransactionDependencies();
      closeModal();
    },
  });

  const deleteTransaction = useMutation({
    mutationFn: (id: string) => fetchJson(`/api/credit-transactions/${id}`, { method: "DELETE" }),
    onMutate: (id) => ({ previousTx: getCachedCreditTransaction(id) }),
    onSuccess: (_result, _id, context) => {
      syncCreditTransactionCaches({ previousTx: context?.previousTx ?? null, nextTx: null });
      invalidateCreditTransactionDependencies();
      setDeletingTransactionIds((current) => current.filter((item) => item !== _id));
      if (editingTransactionId === _id) {
        setIsModalOpen(false);
        setEditingTransactionId(null);
      }
    },
    onError: (_error, id) => {
      setDeletingTransactionIds((current) => current.filter((item) => item !== id));
    },
  });

  const toggleAllocated = useMutation({
    mutationFn: ({ id, isAllocated }: { id: string; isAllocated: boolean }) => {
      const current = getCachedCreditTransaction(id);
      if (!current) throw new Error("Reload this transaction before changing its status.");
      return fetchJson<CreditCardTransaction>(`/api/credit-transactions/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isAllocated, expectedUpdatedAt: current.updatedAt }),
      });
    },
    onMutate: ({ id }) => ({ previousTx: getCachedCreditTransaction(id) }),
    onSuccess: (transaction: CreditCardTransaction, _variables, context) => {
      syncCreditTransactionCaches({ previousTx: context?.previousTx ?? null, nextTx: transaction });
      invalidateCreditTransactionDependencies();
    },
  });

  const importMaybankCsv = useMutation({
    mutationFn: async (payload: { creditCardId: string; csvContent: string; importRunId: string }) =>
      fetchJson<{
        imported: number;
        skippedDuplicates: number;
        skippedPayments: number;
        totalRows: number;
      }>("/api/credit-transactions/import-maybank", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `maybank:${payload.importRunId}:0`,
        },
        body: JSON.stringify(payload),
      }),
    onSuccess: (result) => {
      setImportMessage(
        `Maybank CSV imported: ${result.imported} added, ${result.skippedDuplicates} duplicates skipped, ${result.skippedPayments} payment rows skipped.`,
      );
      invalidateCreditTransactionDependencies();
    },
    onError: (error) => {
      setImportMessage(error instanceof Error ? error.message : "Maybank CSV import failed.");
    },
  });

  useEffect(() => {
    if (!importMaybankCsv.isPending) {
      setImportProgress((current) => (current > 0 ? 100 : 0));
      const timeout = window.setTimeout(() => setImportProgress(0), 500);
      return () => window.clearTimeout(timeout);
    }

    setImportProgress(8);
    const interval = window.setInterval(() => {
      setImportProgress((current) => {
        if (current >= 90) return current;
        if (current < 35) return current + 12;
        if (current < 65) return current + 7;
        return current + 3;
      });
    }, 180);

    return () => window.clearInterval(interval);
  }, [importMaybankCsv.isPending]);

  const accountCreditTxn = useMutation({
    mutationFn: (payload: {
      id: string;
      action: "DEDUCT" | "RECEIVABLE";
      accountId?: string;
      budgetId?: string;
      destinationAccountId?: string;
      destinationBudgetId?: string;
      receivableDate?: string;
      transactionDate?: string;
      amountCents?: number;
      title?: string;
      notes?: string;
      smartReviewFingerprint?: string;
      smartReviewGeneratedAt?: string;
      ruleDraft?: SmartReviewRuleDraft;
    }) => {
      const { ruleDraft: _ruleDraft, ...requestPayload } = payload;
      return fetchJson(`/api/credit-transactions/${payload.id}/accounting`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": `credit-account:${payload.id}` },
        body: JSON.stringify(requestPayload),
      });
    },
    onMutate: ({ id }) => ({ previousTx: getCachedCreditTransaction(id) }),
    onSuccess: (_result, variables, mutationContext) => {
      setImportMessage(
        variables.action === "DEDUCT"
          ? "Credit transaction deducted and marked accounted."
          : "Receivable created and credit transaction marked accounted.",
      );
      if (mutationContext?.previousTx) {
        syncCreditTransactionCaches({
          previousTx: mutationContext.previousTx,
          nextTx: { ...mutationContext.previousTx, isAllocated: true },
        });
      }
      invalidateCreditAccountingDependencies();
      void queryClient.invalidateQueries({ queryKey: queryKeys.key(["smart-review", context.data?.workspaceId]), refetchType: "active" });
      if (variables.ruleDraft) setSuggestedRulePrompt(variables.ruleDraft);
      if (variables.action === "DEDUCT") {
        closeAccountingModal();
      } else {
        closeReceivableModal();
      }
    },
    onError: (error) => {
      setImportMessage(error instanceof Error ? error.message : "Failed to account for credit transaction.");
    },
  });

  const updateSmartReviewName = useMutation({
    mutationFn: ({ id, subject }: { id: string; subject: string }) => {
      const current = getCachedCreditTransaction(id);
      if (!current) throw new Error("Reload this transaction before changing its name.");
      return fetchJson<CreditCardTransaction>(`/api/credit-transactions/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subject, expectedUpdatedAt: current.updatedAt }),
      });
    },
    onMutate: ({ id }) => ({ previousTx: getCachedCreditTransaction(id) }),
    onSuccess: (transaction: CreditCardTransaction, _variables, mutationContext) => {
      syncCreditTransactionCaches({ previousTx: mutationContext?.previousTx ?? null, nextTx: transaction });
      setImportMessage(`Transaction name updated to “${transaction.subject}”.`);
      invalidateCreditTransactionDependencies();
      void queryClient.invalidateQueries({ queryKey: queryKeys.key(["smart-review", context.data?.workspaceId]), refetchType: "active" });
    },
    onError: (error) => {
      setImportMessage(error instanceof Error ? error.message : "Failed to update the transaction name.");
    },
  });

  const createSuggestedRule = useMutation({
    mutationFn: async (draft: SmartReviewRuleDraft) => {
      if (!context.data?.workspaceId) throw new Error("Workspace is unavailable.");
      const current = await fetchJson<{ workspaceId: string; rules: Array<Record<string, unknown>> }>(
        `/api/credit-transactions/auto-rules?workspaceId=${context.data.workspaceId}`,
      );
      const duplicate = current.rules.some((rule) =>
        Array.isArray(rule.filters) && rule.filters.some((filter) =>
          typeof filter === "string" && filter.trim().toLocaleLowerCase() === draft.filter.toLocaleLowerCase(),
        ),
      );
      if (duplicate) return { alreadyExists: true };
      const rule = {
        id: crypto.randomUUID(),
        name: draft.name,
        enabled: true,
        action: "DEDUCT_SAME_WORKSPACE",
        filters: [draft.filter],
        sourceBudgetId: draft.sourceBudgetId,
        destinationBudgetId: draft.destinationBudgetId,
      };
      await fetchJson("/api/credit-transactions/auto-rules", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: context.data.workspaceId, rules: [...current.rules, rule] }),
      });
      return { alreadyExists: false };
    },
    onSuccess: (result) => {
      setImportMessage(result.alreadyExists ? "A matching auto-accounting rule already exists." : "Auto-accounting rule created.");
      setSuggestedRulePrompt(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.key(["credit-txn-auto-rules", context.data?.workspaceId]) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.key(["smart-review", context.data?.workspaceId]), refetchType: "active" });
    },
    onError: (error) => {
      setImportMessage(error instanceof Error ? error.message : "Failed to create the suggested rule.");
    },
  });

  const updateSharedPaymentDue = useMutation({
    mutationFn: (payload: {
      cardId?: string;
      statementMonth: number;
      statementYear: number;
      paymentDueDate: string | null;
    }) =>
      fetchJson<{ ok: true; updatedCount: number }>("/api/credit-transactions/payment-due", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    onSuccess: (result, payload) => {
      setPaymentDueMessage(getPaymentDueUpdateMessage(result.updatedCount));
      const cached = queryClient.getQueriesData<CreditTransactionsQueryData>({ queryKey: creditTransactionsKeyPrefix });
      for (const [queryKey, value] of cached) {
        if (!value) continue;
        const nextTransactions = value.transactions.map((tx) => {
          const cardMatches = !payload.cardId || tx.creditCardId === payload.cardId;
          const yearMatches = tx.statementYear === payload.statementYear;
          const monthMatches = tx.statementMonth === payload.statementMonth;
          if (!cardMatches || !yearMatches || !monthMatches) return tx;
          return {
            ...tx,
            paymentDueDate: payload.paymentDueDate,
          };
        });
        queryClient.setQueryData<CreditTransactionsQueryData>(queryKey, {
          ...value,
          transactions: nextTransactions,
        });
      }
      invalidateCreditTransactionDependencies();
    },
    onError: (error) => {
      setSharedPaymentDueDate(earliestPaymentDueDate ? toDateInputValue(earliestPaymentDueDate) : "");
      setPaymentDueMessage(error instanceof Error ? error.message : "Failed to update payment due date.");
    },
  });

  const makePayment = useMutation({
    mutationFn: (payload: {
      cardId: string;
      statementMonth: number;
      statementYear: number;
      amountCents: number;
    }) =>
      fetchJson<CreditCardPaymentResponse>("/api/credit-transactions/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify(payload),
      }),
    onSuccess: (result) => {
      setImportMessage(`Payment recorded for ${formatCurrency(result.paidAmountCents)}.`);
      syncCreditTransactionCaches({
        previousTx: null,
        nextTx: result.paymentTransaction,
      });
      invalidateCreditAccountingDependencies();
    },
    onError: (error) => {
      setImportMessage(error instanceof Error ? error.message : "Failed to make payment.");
    },
  });

  const applyCardSchedule = (cardId: string, date: string) => {
    const schedule = getCardStatementSchedule(sortedCards.find((card) => card.id === cardId), date);
    setFormStatementMonth(schedule ? String(schedule.statementMonth) : "");
    setFormStatementYear(schedule ? String(schedule.statementYear) : "");
    setFormPaymentDue(schedule ? toDateInputValue(schedule.paymentDueDate.toISOString()) : "");
  };

  const openModal = () => {
    const date = toDateInputValue(new Date().toISOString());
    const cardId = selectedCardId !== "all" ? selectedCardId : sortedCards[0]?.id || "";
    setFormCardId(cardId);
    setEditingTransactionId(null);
    setEditingUpdatedAt(null);
    setFormDate(date);
    applyCardSchedule(cardId, date);
    setFormSubject("");
    setFormAmount("");
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    setEditingTransactionId(null);
  };

  const openEditModal = (tx: CreditCardTransaction) => {
    setEditingTransactionId(tx.id);
    setEditingUpdatedAt(tx.updatedAt);
    setFormCardId(tx.creditCardId);
    setFormDate(toDateInputValue(tx.transactionDate));
    setFormPaymentDue(tx.paymentDueDate ? toDateInputValue(tx.paymentDueDate) : "");
    setFormStatementMonth(String(tx.statementMonth));
    setFormStatementYear(String(tx.statementYear));
    setFormSubject(tx.subject);
    setFormAmount((tx.amountCents / 100).toFixed(2));
    setIsModalOpen(true);
  };

  const openDeductModal = (tx: CreditCardTransaction) => {
    setAccountingTarget(tx);
    // Validate that the previously selected account still exists, otherwise use first available
    const validAccountIds = new Set((bankAccounts.data ?? []).map((a) => a.id));
    const validBudgetIds = new Set((budgets.data ?? []).map((b) => b.id));

    const initialAccountId =
      validAccountIds.has(deductAccountId) ? deductAccountId : (bankAccounts.data?.[0]?.id ?? "");
    setDeductAccountId(initialAccountId);

    // Validate that the previously selected budget exists for the selected account
    const budgetsForAccount = (budgets.data ?? []).filter((b) => b.accountId === initialAccountId);
    const initialBudgetId =
      validBudgetIds.has(deductBudgetId) && budgetsForAccount.some((b) => b.id === deductBudgetId)
        ? deductBudgetId
        : (budgetsForAccount[0]?.id ?? "");
    setDeductBudgetId(initialBudgetId);

    const initialDestinationAccountId =
      defaultReceivableAccountId && validAccountIds.has(defaultReceivableAccountId)
        ? defaultReceivableAccountId
        : "";
    const destinationBudgets = (budgets.data ?? []).filter((budget) => budget.accountId === initialDestinationAccountId);
    setDeductDestinationAccountId(initialDestinationAccountId);
    setDeductDestinationBudgetId(
      defaultReceivableBudgetId && destinationBudgets.some((budget) => budget.id === defaultReceivableBudgetId)
        ? defaultReceivableBudgetId
        : (destinationBudgets[0]?.id ?? ""),
    );
    setIsAccountingModalOpen(true);
  };

  const closeAccountingModal = () => {
    setIsAccountingModalOpen(false);
    setAccountingTarget(null);
  };

  const openReceivableModal = (tx: CreditCardTransaction) => {
    setReceivableTarget(tx);
    setReceivableDate(toMonthEndDateInputValue(tx.transactionDate));
    setReceivableTxnDate(toDateInputValue(tx.transactionDate));
    setReceivableAmount((tx.amountCents / 100).toFixed(2));
    setReceivableTitle(tx.subject);
    setReceivableNotes("");
    setUseCrossWorkspaceReceivableSource(false);
    setReceivableSourceWorkspaceId("");
    setReceivableSourceAccountId("");
    setReceivableSourceBudgetId("");
    setIsReceivableModalOpen(true);
  };

  const closeReceivableModal = () => {
    setIsReceivableModalOpen(false);
    setReceivableTarget(null);
    setReceivableTitle("");
    setReceivableNotes("");
    setUseCrossWorkspaceReceivableSource(false);
    setReceivableSourceWorkspaceId("");
    setReceivableSourceAccountId("");
    setReceivableSourceBudgetId("");
  };

  const onPickMaybankCsv = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (selectedCardId === "all") {
      setImportMessage("Select a specific card before importing a Maybank CSV.");
      return;
    }

    try {
      const csvContent = await file.text();
      importMaybankCsv.mutate({
        creditCardId: selectedCardId,
        csvContent,
        importRunId: crypto.randomUUID(),
      });
    } catch {
      setImportMessage("Failed to read CSV file.");
    }
  };

  const filteredBudgets = useMemo(
    () => (budgets.data ?? []).filter((budget) => budget.accountId === deductAccountId),
    [budgets.data, deductAccountId],
  );
  const filteredDestinationBudgets = useMemo(
    () => (budgets.data ?? []).filter((budget) => budget.accountId === deductDestinationAccountId),
    [budgets.data, deductDestinationAccountId],
  );

  const onSubmitDeduct = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!accountingTarget || !deductAccountId || !deductBudgetId) return;
    const sourceAccount = bankAccounts.data?.find((account) => account.id === deductAccountId);
    const sourceBudget = budgets.data?.find((budget) => budget.id === deductBudgetId);
    const destinationAccount = bankAccounts.data?.find((account) => account.id === deductDestinationAccountId);
    const destinationBudget = budgets.data?.find((budget) => budget.id === deductDestinationBudgetId);
    const confirmed = await confirm({
      title: "Confirm card accounting",
      message: "This posts the card charge into the ledger and marks the imported card transaction as accounted.",
      confirmLabel: "Post accounting entry",
      workspace: { name: context.data?.workspaceName || "Current workspace", role: context.data?.role || "EDITOR" },
      details: [
        { label: "Source", value: `${sourceAccount?.name || "Bank account"} · ${sourceBudget?.name || "Sub-account"}` },
        { label: "Destination", value: destinationBudget ? `${destinationAccount?.name || "Bank account"} · ${destinationBudget.name}` : accountingTarget.creditCard.cardName },
        { label: "Amount", value: formatCurrency(accountingTarget.amountCents), tone: "negative" },
        { label: "Date", value: new Date(accountingTarget.transactionDate).toLocaleDateString("en-SG") },
        { label: "Resulting source balance", value: formatCurrency((sourceBudget?.availableCents ?? 0) - accountingTarget.amountCents), tone: "negative" },
        ...(destinationBudget ? [{ label: "Resulting destination balance", value: formatCurrency(destinationBudget.availableCents + accountingTarget.amountCents), tone: "positive" as const }] : []),
      ],
      reversal: "Available from Transactions as an immutable compensating entry.",
    });
    if (!confirmed) return;
    accountCreditTxn.mutate({
      id: accountingTarget.id,
      action: "DEDUCT",
      accountId: deductAccountId,
      budgetId: deductBudgetId,
      ...(deductDestinationAccountId && deductDestinationBudgetId ? {
        destinationAccountId: deductDestinationAccountId,
        destinationBudgetId: deductDestinationBudgetId,
      } : {}),
    });
  };

  const onSubmitReceivable = (event: SubmitEvent) => {
    event.preventDefault();
    if (!receivableTarget || !receivableDate || !receivableAmount) return;
    const accountId = useCrossWorkspaceReceivableSource
      ? receivableSourceAccountId || undefined
      : defaultReceivableAccountId || undefined;
    const budgetId = useCrossWorkspaceReceivableSource
      ? receivableSourceBudgetId || undefined
      : defaultReceivableBudgetId || undefined;
    if (useCrossWorkspaceReceivableSource && (!accountId || !budgetId)) return;
    accountCreditTxn.mutate({
      id: receivableTarget.id,
      action: "RECEIVABLE",
      receivableDate: new Date(`${receivableDate}T00:00:00.000Z`).toISOString(),
      transactionDate: receivableTxnDate ? new Date(`${receivableTxnDate}T00:00:00.000Z`).toISOString() : undefined,
      amountCents: Math.round(Number(receivableAmount) * 100),
      title: receivableTitle || receivableTarget.subject,
      notes: receivableNotes || undefined,
      accountId,
      budgetId,
    });
  };

  useEffect(() => {
    if (!isReceivableModalOpen) return;
    if (!receivableTxnDate) return;
    setReceivableDate(toMonthEndDateInputValue(receivableTxnDate));
  }, [isReceivableModalOpen, receivableTxnDate]);

  useEffect(() => {
    if (!useCrossWorkspaceReceivableSource) return;
    if (!receivableSourceAccountId) return;
    if (receivableSourceBudgetId) return;
    const firstMatchingBudget = (receivableSourceBudgets.data ?? []).find(
      (budget) => budget.accountId === receivableSourceAccountId,
    );
    if (firstMatchingBudget) {
      setReceivableSourceBudgetId(firstMatchingBudget.id);
    }
  }, [
    useCrossWorkspaceReceivableSource,
    receivableSourceAccountId,
    receivableSourceBudgetId,
    receivableSourceBudgets.data,
  ]);

  useEffect(() => {
    setSharedPaymentDueDate(earliestPaymentDueDate ? toDateInputValue(earliestPaymentDueDate) : "");
  }, [earliestPaymentDueDate, selectedCardId, selectedMonth, selectedYear]);

  const onSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    if (!formCardId || !formDate || !formSubject || !formAmount || !formStatementMonth || !formStatementYear) return;

    const payload = {
      creditCardId: formCardId,
      transactionDate: new Date(formDate).toISOString(),
      paymentDueDate: formPaymentDue ? new Date(formPaymentDue).toISOString() : null,
      statementMonth: Number.parseInt(formStatementMonth, 10),
      statementYear: Number.parseInt(formStatementYear, 10),
      amountCents: Math.round(Number.parseFloat(formAmount) * 100),
      subject: formSubject,
    };

    if (editingTransactionId) {
      if (!editingUpdatedAt) return;
      updateTransaction.mutate({
        id: editingTransactionId,
        payload: { ...payload, expectedUpdatedAt: editingUpdatedAt },
      });
      return;
    }

    createTransaction.mutate({
      creditCardId: formCardId,
      transactionDate: payload.transactionDate,
      paymentDueDate: payload.paymentDueDate ?? undefined,
      statementMonth: payload.statementMonth,
      statementYear: payload.statementYear,
      amountCents: payload.amountCents,
      subject: payload.subject,
    });
  };

  const getCardCount = (cardId: string) => {
    return cardCounts.find((c) => c.creditCardId === cardId)?._count.id || 0;
  };

  const closeMobileCardPicker = () => {
    setIsMobileCardPickerOpen(false);
    setMobileCardQuery("");
  };

  const selectMobileCard = (cardId: string) => {
    setSelectedCardId(cardId);
    closeMobileCardPicker();
    focusPickerTrigger(mobileCardPickerRef.current);
  };

  const selectPeriod = (period: StatementPeriodOption | null) => {
    setSelectedMonth(period ? period.month : -1);
    if (period) setSelectedYear(period.year);
  };

  const selectMobilePeriod = (period: StatementPeriodOption | null) => {
    selectPeriod(period);
    setIsMobileMonthPickerOpen(false);
    focusPickerTrigger(mobileMonthPickerRef.current);
  };

  const scrollCardRail = (direction: -1 | 1) => {
    const container = cardBarRef.current;
    if (!container) return;
    container.scrollBy({
      left: direction * Math.max(240, container.clientWidth * 0.72),
      behavior: getMotionSafeScrollBehavior(),
    });
  };

  const confirmDeleteTransaction = async (transactionId: string) => {
    const transaction = getCachedCreditTransaction(transactionId);
    if (!(await confirm({
      title: "Delete credit card transaction?",
      message: "This permanently removes the imported card record. Any separate ledger entries remain auditable.",
      confirmLabel: "Delete permanently",
      destructive: true,
      workspace: { name: context.data?.workspaceName || "Current workspace", role: context.data?.role || "EDITOR" },
      details: transaction ? [
        { label: "Transaction", value: transaction.subject },
        { label: "Amount", value: formatCurrency(transaction.amountCents), tone: "negative" },
        { label: "Date", value: new Date(transaction.transactionDate).toLocaleDateString("en-SG") },
      ] : undefined,
      reversal: "This imported record cannot be restored automatically.",
    }))) return;
    if (deletingTransactionIds.includes(transactionId)) return;
    setDeletingTransactionIds((current) => [...current, transactionId]);
    window.setTimeout(() => {
      deleteTransaction.mutate(transactionId);
    }, 180);
  };

  const paymentDue = getPaymentDuePresentation(sharedPaymentDueDate);
  const displayedPaymentDueDate = paymentDue.date;
  const paymentDueLabel = paymentDue.label;

  const canEditSharedPaymentDue = selectedMonth >= 0;
  const hasMonthlyPaymentBalance =
    selectedCardId !== "all" &&
    selectedMonth >= 0 &&
    payableAmountCents > 0;
  const canMakePayment =
    hasMonthlyPaymentBalance &&
    Boolean(defaultReceivableAccountId) &&
    Boolean(defaultReceivableBudgetId);
  const saveSharedPaymentDue = (paymentDueDate: string) => {
    if (!canEditSharedPaymentDue) return;
    setSharedPaymentDueDate(paymentDueDate);
    setPaymentDueMessage("");
    updateSharedPaymentDue.mutate({
      ...(selectedCardId !== "all" ? { cardId: selectedCardId } : {}),
      statementMonth: selectedMonth + 1,
      statementYear: selectedYear,
      paymentDueDate: paymentDueDate ? new Date(`${paymentDueDate}T00:00:00.000Z`).toISOString() : null,
    });
  };
  const openSharedPaymentDuePicker = () => {
    const picker = paymentDueInputRef.current;
    if (!picker || !canEditSharedPaymentDue || updateSharedPaymentDue.isPending) return;
    picker.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (typeof picker.showPicker === "function") {
      try {
        picker.showPicker();
        return;
      } catch {
        // Fall through for browsers that expose showPicker but cannot open it.
      }
    }
    picker.click();
  };
  const submitPayment = async () => {
    if (!selectedCard || selectedMonth < 0 || payableAmountCents <= 0) return;
    const sourceAccount = bankAccounts.data?.find((account) => account.id === defaultReceivableAccountId);
    const sourceBudget = budgets.data?.find((budget) => budget.id === defaultReceivableBudgetId);
    const confirmed = await confirm({
      title: "Confirm card payment",
      message: "This creates a bank-ledger deduction and an offsetting entry against the selected card statement.",
      confirmLabel: "Make payment",
      cancelLabel: "Cancel",
      workspace: { name: context.data?.workspaceName || "Current workspace", role: context.data?.role || "EDITOR" },
      details: [
        { label: "Source", value: `${sourceAccount?.name || "Default receivable account"} · ${sourceBudget?.name || "Default receivable sub-account"}` },
        { label: "Destination", value: `${selectedCard.cardName} · ${MONTHS[selectedMonth]} ${selectedYear}` },
        { label: "Amount", value: formatCurrency(payableAmountCents), tone: "negative" },
        { label: "Date", value: new Date().toLocaleDateString("en-SG") },
        { label: "Resulting source balance", value: formatCurrency((sourceBudget?.availableCents ?? 0) - payableAmountCents), tone: "negative" },
        { label: "Resulting statement balance", value: formatCurrency(0), tone: "positive" },
      ],
      reversal: "Available from Transactions as an immutable compensating entry; the card statement entry remains auditable.",
    });
    if (!confirmed) {
      return;
    }
    makePayment.mutate({
      cardId: selectedCard.id,
      statementMonth: selectedMonth + 1,
      statementYear: selectedYear,
      amountCents: payableAmountCents,
    });
  };

  const openSmartReviewEditor = (transaction: CreditCardTransaction, suggestion: SmartReviewSuggestion) => {
    const action = suggestion.action;
    if (!action) {
      openEditModal(transaction);
      return;
    }
    if (action.type === "DEDUCT") {
      openDeductModal(transaction);
      setDeductAccountId(action.accountId);
      setDeductBudgetId(action.budgetId);
      setDeductDestinationAccountId(action.destinationAccountId ?? "");
      setDeductDestinationBudgetId(action.destinationBudgetId ?? "");
      return;
    }
    openReceivableModal(transaction);
    if (action.sourceWorkspaceId && action.sourceWorkspaceId !== context.data?.workspaceId) {
      setUseCrossWorkspaceReceivableSource(true);
      setReceivableSourceWorkspaceId(action.sourceWorkspaceId);
      setReceivableSourceAccountId(action.accountId ?? "");
      setReceivableSourceBudgetId(action.budgetId ?? "");
    }
  };

  const approveSmartReview = (transaction: CreditCardTransaction, suggestion: SmartReviewSuggestion) => {
    if (!suggestion.action || !suggestion.canApprove) return;
    const reviewFields = {
      smartReviewFingerprint: suggestion.inputFingerprint,
      smartReviewGeneratedAt: suggestion.generatedAt,
      ruleDraft: suggestion.ruleDraft,
    };
    if (suggestion.action.type === "DEDUCT") {
      accountCreditTxn.mutate({
        id: transaction.id,
        action: "DEDUCT",
        accountId: suggestion.action.accountId,
        budgetId: suggestion.action.budgetId,
        destinationAccountId: suggestion.action.destinationAccountId,
        destinationBudgetId: suggestion.action.destinationBudgetId,
        ...reviewFields,
      });
      return;
    }
    if (transaction.amountCents <= 0) return;
    accountCreditTxn.mutate({
      id: transaction.id,
      action: "RECEIVABLE",
      receivableDate: new Date(`${toMonthEndDateInputValue(transaction.transactionDate)}T00:00:00.000Z`).toISOString(),
      transactionDate: new Date(transaction.transactionDate).toISOString(),
      title: suggestion.normalizedMerchant || transaction.subject,
      amountCents: transaction.amountCents,
      accountId: suggestion.action.accountId,
      budgetId: suggestion.action.budgetId,
      ...reviewFields,
    });
  };

  const dismissAllSmartReviewSuggestions = () => {
    setDismissedSmartReviewIds((smartReview.data?.suggestions ?? []).map((suggestion) => suggestion.transactionId));
  };

  const confirmSuggestedRule = async () => {
    if (!suggestedRulePrompt) return;
    const examples = suggestedRulePrompt.previewSubjects.length
      ? ` Recent examples: ${suggestedRulePrompt.previewSubjects.join("; ")}.`
      : "";
    const confirmed = await confirm({
      title: "Create auto-accounting rule?",
      message: `Future transaction subjects containing “${suggestedRulePrompt.filter}” will use this accounting path. The filter matches ${suggestedRulePrompt.recentMatchCount} recent transaction${suggestedRulePrompt.recentMatchCount === 1 ? "" : "s"}.${examples}`,
      confirmLabel: "Create Rule",
      cancelLabel: "Not Now",
    });
    if (confirmed) createSuggestedRule.mutate(suggestedRulePrompt);
  };

  if (sortedCards.length === 0) {
    return (
      <div className="cct-container">
        <div className="card cct-card-prerequisite">
          <EmptyState
            icon="💳"
            title="Add a credit card first"
            description="Credit card transactions need a card to attach to. Add your card details, then return here to record transactions and payment due dates."
            action={(
              <Link className="btn btn-primary" href={routeWorkspaceId ? buildWorkspacePath(routeWorkspaceId, "/credit-cards?add=1") : "/credit-cards?add=1"}>
                <Plus size={18} aria-hidden="true" />
                Add a credit card
              </Link>
            )}
          />
        </div>
      </div>
    );
  }

  function renderCardPickerTrigger() {
    const selectedCardCount = selectedCard ? getCardCount(selectedCard.id) : unaccountedCardCountTotal;
    return (
      <Button
        type="button"
        className="cct-mobile-card-trigger"
        aria-expanded={isMobileCardPickerOpen}
        aria-controls="mobile-credit-card-options"
        onClick={() => {
          if (isMobileCardPickerOpen) {
            closeMobileCardPicker();
          } else {
            setIsMobileMonthPickerOpen(false);
            setIsYearPickerOpen(false);
            setIsMobileCardPickerOpen(true);
          }
        }}
      >
        <span className="cct-mobile-card-leading" aria-hidden="true">
          {selectedCard && selectedCardLogo && !failedLogos[selectedCard.id] ? (
            <Image
              src={selectedCardLogo}
              alt=""
              width={32}
              height={22}
              sizes="32px"
              className="cct-mobile-card-logo"
              onError={() => setFailedLogos((current) => ({ ...current, [selectedCard.id]: true }))}
            />
          ) : (
            <span className="cct-mobile-card-fallback">{selectedCard ? "💳" : "📋"}</span>
          )}
        </span>
        <span className="cct-mobile-card-copy">
          <strong>{selectedCard?.cardName ?? "All cards"}</strong>
          <small>
            {describeCreditCard(selectedCard, sortedCards.length)}
          </small>
        </span>
        {selectedCardCount > 0 ? <span className="cct-mobile-card-count">{selectedCardCount}</span> : null}
        <ChevronDown size={19} aria-hidden="true" />
      </Button>
    );
  }

  function renderMobileCardOption(card: CreditCard) {
    const bank = getSingaporeBankByName(card.bankName);
    const logo = getBankLogoUrl(bank);
    const count = getCardCount(card.id);
    const isSelected = selectedCardId === card.id;
    return (
      <Button
        key={card.id}
        type="button"
        className={`cct-mobile-card-option${isSelected ? " is-selected" : ""}`}
        aria-pressed={isSelected}
        onClick={() => selectMobileCard(card.id)}
      >
        <span className="cct-mobile-card-leading" aria-hidden="true">
          {logo && !failedLogos[card.id] ? (
            <Image
              src={logo}
              alt=""
              width={28}
              height={18}
              sizes="28px"
              className="cct-mobile-card-logo"
              loading="lazy"
              onError={() => setFailedLogos((current) => ({ ...current, [card.id]: true }))}
            />
          ) : (
            <span className="cct-mobile-card-fallback">💳</span>
          )}
        </span>
        <span className="cct-mobile-card-copy">
          <strong>{card.cardName}</strong>
          <small>{card.bankName || "Card"} ••{card.last4Digit}</small>
        </span>
        {count > 0 ? <span className="cct-mobile-card-count">{count}</span> : null}
        {isSelected ? <Check size={18} aria-hidden="true" /> : <span className="cct-mobile-card-check-space" />}
      </Button>
    );
  }

  function renderTransactionRow(tx: CreditCardTransaction) {
    const isDeleting = deletingTransactionIds.includes(tx.id);
    const reviewSuggestion = smartReviewByTransactionId.get(tx.id);
    const showReviewSuggestion = Boolean(
      isSmartReviewMode &&
      !tx.isAllocated &&
      reviewSuggestion &&
      !dismissedSmartReviewIds.includes(tx.id),
    );



    return (
      <Fragment key={tx.id}>
        <tr
          className={`cct-transaction-row ${tx.isAllocated ? "allocated" : "unallocated"}${isDeleting ? " cct-row-deleting" : ""}${showReviewSuggestion ? " has-smart-review" : ""}`}
        >
          <td className="cct-tx-date" data-label="Date">
            <span className="cct-tx-day">{formatDate(tx.transactionDate, selectedYear)}</span>
          </td>
          <td className="cct-tx-subject" data-label="Subject">
            <div className="cct-subject-wrapper">
              <span>{tx.subject}</span>
            </div>
          </td>
          <td className={`cct-tx-amount ${getAmountToneClass(tx.amountCents)}`} data-label="Amount">{formatCurrency(tx.amountCents)}</td>
          <td className="cct-tx-card" data-label="Card">
            <label className="cct-card-checkbox">
              <Input
                type="checkbox"
                checked={tx.isAllocated}
                onChange={() => toggleAllocated.mutate({ id: tx.id, isAllocated: !tx.isAllocated })}
                disabled={tx.isAllocated}
                aria-label={`${tx.subject} accounted`}
              />
              <span>{tx.creditCard.cardName}</span>
            </label>
          </td>
          <td className="cct-tx-actions" data-label="Actions">
            {!tx.isAllocated ? (
              <>
                <Button
                  className="btn btn-ghost btn-icon cct-action-btn cct-action-accounting"
                  onClick={() => openDeductModal(tx)}
                  disabled={accountCreditTxn.isPending || isDeleting}
                  title="Deduct transaction"
                  aria-label="Deduct transaction"
                >
                  ➖
                </Button>
                <Button
                  className="btn btn-ghost btn-icon cct-action-btn cct-action-accounting"
                  onClick={() => openReceivableModal(tx)}
                  disabled={accountCreditTxn.isPending || isDeleting}
                  title="Create receivable"
                  aria-label="Create receivable"
                >
                  🧾
                </Button>
              </>
            ) : (
              <span className="cct-action-placeholder" aria-hidden="true" />
            )}
            <Button
              className="btn btn-ghost btn-icon cct-action-btn cct-action-edit"
              onClick={() => openEditModal(tx)}
              disabled={updateTransaction.isPending || isDeleting}
              title="Edit transaction"
              aria-label={`Edit transaction: ${tx.subject}`}
            >
              ✏️
            </Button>
            <Button
              className="btn btn-ghost btn-icon cct-action-btn cct-action-delete"
              onClick={() => confirmDeleteTransaction(tx.id)}
              disabled={deleteTransaction.isPending || isDeleting}
              title="Delete transaction"
              aria-label={`Delete transaction: ${tx.subject}`}
            >
              🗑
            </Button>
          </td>
        </tr>
        {showReviewSuggestion && reviewSuggestion ? (
          renderReviewSuggestion(tx, reviewSuggestion, isDeleting)
        ) : null}
      </Fragment>
    );
  }

  function renderReviewSuggestion(tx: CreditCardTransaction, reviewSuggestion: SmartReviewSuggestion, isDeleting: boolean) {
    const hasNameRecommendation = Boolean(reviewSuggestion?.nameRecommendation);
    return (
      <tr className={`cct-smart-review-row is-${reviewSuggestion.state.toLocaleLowerCase().replaceAll("_", "-")}`}>
        <td colSpan={5}>
          <article className="cct-smart-review-card" aria-label={`Smart Review for ${tx.subject}`}>
            <div className="cct-smart-review-card-header">
              {hasNameRecommendation ? (
                <div className="cct-smart-review-merchant">
                  <span className="cct-smart-review-eyebrow">Name recommendation</span>
                  <strong className="cct-smart-review-recommended-name">{reviewSuggestion.nameRecommendation}</strong>
                  <span className="cct-smart-review-original">Current: “{tx.subject}”</span>
                </div>
              ) : null}
              <div className="cct-smart-review-badges">
                <span className={`cct-smart-review-badge is-${reviewSuggestion.confidence.toLocaleLowerCase().replaceAll("_", "-")}`}>
                  {getSmartReviewConfidenceLabel(reviewSuggestion.confidence)}
                </span>
              </div>
            </div>

            <div className="cct-smart-review-body">
              <div className="cct-smart-review-proposal">
                <div>
                  <span>Suggested</span>
                  <strong>
                    {getSmartReviewProposal(reviewSuggestion)}
                  </strong>
                </div>
                {reviewSuggestion.action ? (
                  <small>
                    Effect: {formatCurrency(tx.amountCents)} will be {describeSmartReviewEffect(reviewSuggestion.action)}. Nothing changes until you confirm.
                  </small>
                ) : null}
              </div>
              <ul className="cct-smart-review-evidence">
                {reviewSuggestion.evidence.map((item) => <li key={item}>{item}</li>)}
                {reviewSuggestion.relatedTransaction ? (
                  <li>
                    Related: {formatDate(reviewSuggestion.relatedTransaction.transactionDate, selectedYear)} · {reviewSuggestion.relatedTransaction.subject}
                  </li>
                ) : null}
              </ul>
            </div>

            {renderReviewSuggestionActions(tx, reviewSuggestion, isDeleting)}
          </article>
        </td>
      </tr>
    );
  }

  function renderReviewSuggestionActions(tx: CreditCardTransaction, reviewSuggestion: SmartReviewSuggestion, isDeleting: boolean) {
    const isReviewApprovalPending = accountCreditTxn.isPending && accountCreditTxn.variables?.id === tx.id;
    const hasNameRecommendation = Boolean(reviewSuggestion?.nameRecommendation);
    const isNameUpdatePending = updateSmartReviewName.isPending && updateSmartReviewName.variables?.id === tx.id;
    return (
      <div className="cct-smart-review-card-actions">
        <Button
          type="button"
          className="btn btn-ghost cct-smart-review-dismiss"
          onClick={() => setDismissedSmartReviewIds((current) => [...current, tx.id])}
        >
          <X size={14} aria-hidden="true" />
          Dismiss
        </Button>
        {hasNameRecommendation ? (
          <Button
            type="button"
            className="btn btn-ghost cct-smart-review-name-update"
            onClick={() => reviewSuggestion.nameRecommendation && updateSmartReviewName.mutate({
              id: tx.id,
              subject: reviewSuggestion.nameRecommendation,
            })}
            disabled={updateSmartReviewName.isPending || accountCreditTxn.isPending || isDeleting}
            aria-busy={isNameUpdatePending}
          >
            <PencilLine size={14} aria-hidden="true" />
            {isNameUpdatePending ? "Updating…" : "Update name"}
          </Button>
        ) : null}
        {reviewSuggestion.action ? (
          <Button
            type="button"
            className={`btn ${reviewSuggestion.canApprove ? "btn-ghost" : "btn-primary"}`}
            onClick={() => openSmartReviewEditor(tx, reviewSuggestion)}
            disabled={accountCreditTxn.isPending || updateSmartReviewName.isPending || isDeleting}
          >
            Review &amp; apply
          </Button>
        ) : null}
        {reviewSuggestion.canApprove ? (
          <Button
            type="button"
            className="btn btn-primary"
            onClick={() => approveSmartReview(tx, reviewSuggestion)}
            disabled={accountCreditTxn.isPending || updateSmartReviewName.isPending || isDeleting}
            aria-busy={isReviewApprovalPending}
          >
            {isReviewApprovalPending ? "Approving…" : "Approve"}
          </Button>
        ) : null}
        {!reviewSuggestion.action ? (
          <>
            <Button
              type="button"
              className="btn btn-ghost"
              onClick={() => openDeductModal(tx)}
              disabled={accountCreditTxn.isPending || updateSmartReviewName.isPending || isDeleting}
            >
              Deduct
            </Button>
            <Button
              type="button"
              className="btn btn-primary"
              onClick={() => openReceivableModal(tx)}
              disabled={accountCreditTxn.isPending || updateSmartReviewName.isPending || isDeleting}
            >
              Create receivable
            </Button>
          </>
        ) : null}
      </div>
    );
  }

  function getSmartReviewStatus() {
    if (smartReview.isLoading) return "Checking rules, prior accounting, duplicates, and merchant patterns…";
    if (smartReview.isError) return "Suggestions could not load. The normal accounting controls still work.";
    if (smartReview.data) return smartReviewSummary;
    return "No visible unaccounted transactions to review.";
  }

  function getTransactionSubmitLabel() {
    if (editingTransactionId) return updateTransaction.isPending ? "Saving..." : "Save Changes";
    return createTransaction.isPending ? "Adding..." : "Add Transaction";
  }

  function renderAllCardsOption() {
    return (
      <Button
        type="button"
        className={`cct-mobile-card-option${selectedCardId === "all" ? " is-selected" : ""}`}
        aria-pressed={selectedCardId === "all"}
        onClick={() => selectMobileCard("all")}
      >
        <span className="cct-mobile-card-leading" aria-hidden="true">
          <span className="cct-mobile-card-fallback">📋</span>
        </span>
        <span className="cct-mobile-card-copy">
          <strong>All cards</strong>
          <small>{sortedCards.length} {sortedCards.length === 1 ? "card" : "cards"}</small>
        </span>
        {unaccountedCardCountTotal > 0 ? <span className="cct-mobile-card-count">{unaccountedCardCountTotal}</span> : null}
        {selectedCardId === "all" ? <Check size={18} aria-hidden="true" /> : <span className="cct-mobile-card-check-space" />}
      </Button>
    );
  }

  function renderCardPicker() {
    return (
      <div className="cct-mobile-card-picker" ref={mobileCardPickerRef}>
        {renderCardPickerTrigger()}
        {isMobileCardPickerOpen ? (
          <div className="cct-mobile-card-dropdown">
            {sortedCards.length > 6 ? (
              <div className="cct-mobile-card-search">
                <Input
                  className="input"
                  type="search"
                  aria-label="Search cards"
                  value={mobileCardQuery}
                  onChange={(event) => setMobileCardQuery(event.target.value)}
                  placeholder="Search cards"
                />
              </div>
            ) : null}
            <fieldset id="mobile-credit-card-options" className="cct-mobile-card-options" aria-label="Credit cards">
              {!mobileCardQuery.trim() ? (
                renderAllCardsOption()
              ) : null}
              {mobileCardOptions.map(renderMobileCardOption)}
              {mobileCardOptions.length === 0 ? (
                <div className="cct-mobile-card-empty">No matching cards.</div>
              ) : null}
            </fieldset>
          </div>
        ) : null}
      </div>
    );
  }

  function renderCardRail() {
    return (
      <div className="cct-card-selector">
        <Button
          type="button"
          className={`cct-card-chip cct-card-chip-all ${selectedCardId === "all" ? "active" : ""}`}
          onClick={() => setSelectedCardId("all")}
        >
          <span className="cct-card-chip-icon">📋</span>
          <span className="cct-card-chip-name">All Cards</span>
          {unaccountedCardCountTotal > 0 && <span className="cct-card-chip-badge">{unaccountedCardCountTotal}</span>}
        </Button>
        <Button
          type="button"
          className="cct-card-rail-button"
          onClick={() => scrollCardRail(-1)}
          disabled={!canScrollCardsLeft}
          aria-label="Show previous cards"
        >
          <ArrowLeft size={18} aria-hidden="true" />
        </Button>
        <div ref={cardBarRef} className="cct-card-bar">
          {sortedCards.map((card) => {
            const bank = getSingaporeBankByName(card.bankName);
            const logo = getBankLogoUrl(bank);
            const count = getCardCount(card.id);
            return (
              <Button
                key={card.id}
                type="button"
                data-card-id={card.id}
                className={`cct-card-chip ${selectedCardId === card.id ? "active" : ""}`}
                onClick={() => setSelectedCardId(card.id)}
              >
                {logo && !failedLogos[card.id] ? (
                  <Image
                    src={logo}
                    alt={card.bankName || ""}
                    width={24}
                    height={16}
                    sizes="24px"
                    className="cct-card-chip-logo"
                    loading="lazy"
                    onError={() => setFailedLogos((prev) => ({ ...prev, [card.id]: true }))}
                  />
                ) : (
                  <span className="cct-card-chip-icon">💳</span>
                )}
                <span className="cct-card-chip-name">{card.cardName}</span>
                {count > 0 && <span className="cct-card-chip-badge">{count}</span>}
              </Button>
            );
          })}
        </div>
        <Button
          type="button"
          className="cct-card-rail-button"
          onClick={() => scrollCardRail(1)}
          disabled={!canScrollCardsRight}
          aria-label="Show more cards"
        >
          <ArrowRight size={18} aria-hidden="true" />
        </Button>
      </div>
    );
  }

  function renderYearFilter() {
    if (statementYearOptions.length === 0) return null;
    return (
      <div className="cct-mobile-period-picker cct-year-picker" ref={yearPickerRef}>
        <Button
          type="button"
          className="cct-mobile-period-trigger cct-year-trigger"
          aria-label="Statement year"
          aria-expanded={isYearPickerOpen}
          aria-controls="statement-year-options"
          onClick={() => {
            closeMobileCardPicker();
            setIsMobileMonthPickerOpen(false);
            setIsYearPickerOpen((current) => !current);
          }}
        >
          <span className="cct-mobile-period-trigger-label">{getCreditYearLabel(selectedYears)}</span>
          <ChevronDown size={17} aria-hidden="true" />
        </Button>
        {isYearPickerOpen ? (
          <fieldset id="statement-year-options" className="cct-mobile-period-dropdown cct-year-dropdown" aria-label="Statement years">
            {statementYearOptions.map((year) => (
              <label key={year} className={`cct-mobile-period-option cct-year-option${selectedYears.includes(year) ? " is-selected" : ""}`}>
                <Input
                  type="checkbox"
                  checked={selectedYears.includes(year)}
                  disabled={selectedYears.length === 1 && selectedYears.includes(year)}
                  onChange={() => {
                    const years = toggleCreditStatementYear(selectedYears, year);
                    setSelectedYears(years);
                    setSelectedYear(years[0]);
                    setSelectedMonth(-1);
                  }}
                />
                <span>{year}</span>
              </label>
            ))}
            <Button type="button" className="btn btn-ghost cct-year-done" onClick={() => {
              setIsYearPickerOpen(false);
              focusPickerTrigger(yearPickerRef.current);
            }}>Done</Button>
          </fieldset>
        ) : null}
      </div>
    );
  }

  function renderPeriodFilters() {
    return (
      <div className="cct-period-filters">
        <div className="cct-mobile-period-selectors" aria-label="Statement period filters">
          <div className="cct-mobile-period-picker cct-mobile-month-picker" ref={mobileMonthPickerRef}>
            <Button
              type="button"
              className={`cct-mobile-period-trigger${selectedMonthPaymentDueTone ? " " + selectedMonthPaymentDueTone : ""}`}
              aria-label="Statement month"
              aria-expanded={isMobileMonthPickerOpen}
              aria-controls="mobile-statement-month-options"
              onClick={() => {
                closeMobileCardPicker();
                setIsYearPickerOpen(false);
                setIsMobileMonthPickerOpen((current) => !current);
              }}
            >
              <span className="cct-mobile-period-trigger-label">{selectedPeriodLabel}</span>
              {selectedMonthPaymentDueTone ? (
                <span className={`cct-mobile-period-due-dot ${selectedMonthPaymentDueTone}`} aria-hidden="true" />
              ) : (
                <span className="cct-mobile-period-dot-space" aria-hidden="true" />
              )}
              <ChevronDown size={17} aria-hidden="true" />
            </Button>
            {isMobileMonthPickerOpen ? (
              <fieldset
                id="mobile-statement-month-options"
                className="cct-mobile-period-dropdown cct-mobile-month-dropdown"
                aria-label="Statement months"
              >
                {[null, ...periodOptions.toReversed()].map((period) => {
                  const month = period?.label ?? ALL_STATEMENTS_LABEL;
                  const paymentDueDate = period ? paymentDueDateByPeriod.get(period.key) : undefined;
                  const paymentDueTone = paymentDueDate ? getPaymentDueTone(paymentDueDate) : "";
                  const isSelected = (period?.key ?? null) === selectedPeriodKey;
                  return (
                    <Button
                      key={month}
                      type="button"
                      className={`cct-mobile-period-option${paymentDueTone ? " " + paymentDueTone : ""}${isSelected ? " is-selected" : ""}`}
                      aria-pressed={isSelected}
                      aria-label={paymentDueDate ? `${month}, payment due` : month}
                      onClick={() => selectMobilePeriod(period)}
                    >
                      <span>{month}</span>
                      {paymentDueTone ? (
                        <span className={`cct-mobile-period-due-dot ${paymentDueTone}`} aria-hidden="true" />
                      ) : (
                        <span className="cct-mobile-period-dot-space" aria-hidden="true" />
                      )}
                      {isSelected ? (
                        <Check size={16} aria-hidden="true" />
                      ) : (
                        <span className="cct-mobile-period-check-space" aria-hidden="true" />
                      )}
                    </Button>
                  );
                })}
              </fieldset>
            ) : null}
          </div>
        </div>
        <div className="cct-period-bar">
          <div className={`cct-month-tabs-shell${isMonthTabsScrolled ? " is-scrolled" : ""}`}>
            <Button
              className={`cct-month-tab cct-month-tab-all ${selectedMonth === -1 ? "active" : ""}`}
              title={`All statements in ${selectedYears.join(", ")}, newest first`}
              onClick={() => selectPeriod(null)}
            >
              All
            </Button>
            <div ref={monthTabsRef} className="cct-month-tabs">
              {periodOptions.map((period) => (
                <Button
                  key={period.key}
                  data-period={period.key}
                  className={`cct-month-tab ${selectedPeriodKey === period.key ? "active" : ""}`}
                  aria-pressed={selectedPeriodKey === period.key}
                  onClick={() => selectPeriod(period)}
                >
                  {period.label}
                </Button>
              ))}
            </div>
          </div>
        </div>
        {renderYearFilter()}
      </div>
    );
  }

  function renderStatementSummary() {
    return (
      <>
        <CreditTransactionSummaryView
          total={totals.total}
          receivableTotal={receivablesSummary.data?.totalCents ?? 0}
          defaultSubaccountName={defaultReceivableSubaccount?.name ?? "Default Subaccount"}
          defaultSubaccountBalance={defaultSubaccountBalance}
          shortfall={totals.unaccounted}
          formatCurrency={formatCurrency}
        />

        {balanceStatus ? <div className={balanceStatus.className}>{balanceStatus.label}</div> : null}

        {hasMonthlyPaymentBalance && (
          <div className="cct-due-panel">
            <div className="cct-due-panel-meta">
              <span className="cct-summary-label">{paymentDueLabel}</span>
            </div>
            <div className="cct-due-panel-controls">
              <span className="cct-due-date-control">
                <Button
                  type="button"
                  className={`cct-due-badge cct-due-date-trigger ${paymentDue.tone} ${updateSharedPaymentDue.isPending ? "is-saving" : ""}`}
                  onClick={openSharedPaymentDuePicker}
                  disabled={!canEditSharedPaymentDue || updateSharedPaymentDue.isPending}
                  aria-label="Change payment due date"
                  title="Change payment due date"
                >
                  {paymentDue.icon}
                  <span>{displayedPaymentDueDate ? formatDate(displayedPaymentDueDate) : "Set date"}</span>
                  {updateSharedPaymentDue.isPending ? <span className="cct-due-saving" aria-hidden="true">…</span> : null}
                </Button>
                <Input
                  ref={paymentDueInputRef}
                  type="date"
                  className="cct-due-picker"
                  value={sharedPaymentDueDate}
                  onChange={(e) => saveSharedPaymentDue(e.target.value)}
                  disabled={!canEditSharedPaymentDue || updateSharedPaymentDue.isPending}
                  tabIndex={-1}
                  aria-label="Payment due date picker"
                />
              </span>
              <Button
                type="button"
                className="btn btn-primary cct-payment-btn"
                onClick={submitPayment}
                disabled={!canMakePayment || makePayment.isPending}
                aria-label={makePayment.isPending ? "Processing payment" : "Make payment"}
                aria-busy={makePayment.isPending}
                title={
                  canMakePayment
                    ? `Make payment of ${formatCurrency(payableAmountCents)}`
                    : "Configure default receivable account and subaccount in Settings"
                }
              >
                {makePayment.isPending ? "Paying…" : "Pay"}
              </Button>
            </div>
          </div>
        )}
        {paymentDueMessage ? (
          <div className="cct-inline-note">{paymentDueMessage}</div>
        ) : null}
      </>
    );
  }

  function renderActions() {
    return (
      <>
        <div className="cct-actions">
          {unaccountedTransactionCount > 0 ? (
            <label className="cct-toggle">
              <Input
                type="checkbox"
                checked={showUnaccountedOnly}
                onChange={(e) => setShowUnaccountedOnly(e.target.checked)}
              />
              <span>Unaccounted only</span>
            </label>
          ) : null}
          <Button
            type="button"
            className={`btn cct-smart-review-toggle${isSmartReviewMode ? " is-active" : ""}`}
            aria-pressed={isSmartReviewMode}
            onClick={() => setIsSmartReviewMode((current) => !current)}
          >
            <Sparkles size={16} aria-hidden="true" />
            <span>Review suggestions</span>
          </Button>
          <Button className="btn btn-primary mobile-primary-create" onClick={openModal} aria-label="Add card transaction" title="Add card transaction">
            <Plus size={18} aria-hidden="true" />
            <span className="mobile-primary-create-label">Add Transaction</span>
          </Button>
          {canImportMaybankCsv && (
            <Button
              type="button"
              className="btn btn-ghost btn-icon cct-import-btn"
              onClick={() => maybankFileInputRef.current?.click()}
              disabled={importMaybankCsv.isPending}
              title={importMaybankCsv.isPending ? "Importing Maybank CSV" : "Import Maybank CSV"}
              aria-label={importMaybankCsv.isPending ? "Importing Maybank CSV" : "Import Maybank CSV"}
            >
              {importMaybankCsv.isPending ? "…" : "📄"}
            </Button>
          )}
          <Input
            ref={maybankFileInputRef}
            type="file"
            accept=".csv,text/csv"
            className="cct-file-input"
            onChange={onPickMaybankCsv}
            disabled={!canImportMaybankCsv || importMaybankCsv.isPending}
          />
        </div>
        {importMessage ? (
          <div className="cct-import-message">
            {importMessage}
          </div>
        ) : null}
        {importProgress > 0 ? (
          <div className="cct-import-progress" aria-label="CSV import progress" aria-live="polite">
            <progress className="cct-import-progress-track" value={Math.min(importProgress, 100)} max={100} />
            <div className="cct-import-progress-text">
              {importMaybankCsv.isPending ? `Importing CSV ${Math.round(importProgress)}%` : "Import complete"}
            </div>
          </div>
        ) : null}

        {suggestedRulePrompt ? (
          <section className="cct-rule-prompt" aria-label="Suggested auto-accounting rule">
            <div>
              <strong>Create a rule for {suggestedRulePrompt.filter}?</strong>
              <span>
                You have used this path {suggestedRulePrompt.recentMatchCount} times. Preview the recent matches before saving an ordinary auto-accounting rule.
              </span>
            </div>
            <div className="cct-rule-prompt-actions">
              <Button type="button" className="btn btn-ghost" onClick={() => setSuggestedRulePrompt(null)}>Not now</Button>
              <Button type="button" className="btn btn-primary" onClick={confirmSuggestedRule} disabled={createSuggestedRule.isPending}>
                {createSuggestedRule.isPending ? "Creating…" : "Preview & create"}
              </Button>
            </div>
          </section>
        ) : null}
      </>
    );
  }

  function renderSmartReviewSummary() {
    if (!isSmartReviewMode) return null;
    return (
      <section className="cct-smart-review-summary" aria-live="polite" aria-busy={smartReview.isLoading || smartReview.isFetching}>
        <div className="cct-smart-review-summary-copy">
          <span className="cct-smart-review-icon" aria-hidden="true"><Sparkles size={18} /></span>
          <div>
            <strong>Smart Review</strong>
            <span>{getSmartReviewStatus()}</span>
          </div>
        </div>
        <div className="cct-smart-review-summary-actions">
          <Button
            type="button"
            className="btn btn-ghost"
            onClick={dismissAllSmartReviewSuggestions}
            disabled={smartReviewCounts.remaining === 0}
          >
            <X size={15} aria-hidden="true" />
            <span>Dismiss all</span>
          </Button>
          <Button
            type="button"
            className="btn btn-ghost cct-smart-review-refresh"
            onClick={() => smartReview.refetch()}
            disabled={smartReview.isFetching || smartReviewTransactionIds.length === 0}
            aria-label="Refresh Smart Review suggestions"
          >
            <RefreshCw size={15} aria-hidden="true" />
            <span>{smartReview.isFetching ? "Checking…" : "Refresh"}</span>
          </Button>
        </div>
      </section>
    );
  }

  function renderTransactionTable() {
    return (
      <div className="cct-table-wrapper">
        <table className="cct-table responsive-data-table">
          <caption className="sr-only">Credit card transactions for the selected card and statement period</caption>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Subject</th>
              <th scope="col">Amount</th>
              <th scope="col">Card</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {isLoading && <CreditTransactionsTableRowsSkeleton />}

            {isError && (
              <tr>
                <td colSpan={5}>
                  <div className="empty-state cct-load-error">
                    <div className="empty-state-icon">⚠️</div>
                    <h3 className="empty-state-title">Failed to load transactions</h3>
                    <Button className="btn btn-primary" onClick={() => refetch()}>
                      Retry
                    </Button>
                  </div>
                </td>
              </tr>
            )}

            {!isLoading && !isError && transactionDateGroups.map((group) => (
              <Fragment key={group.key}>
                <tr className="cct-date-group-row">
                  <td colSpan={5}>
                    <time dateTime={group.dateTime || undefined}>{group.label}</time>
                  </td>
                </tr>
                {group.transactions.map(renderTransactionRow)}
              </Fragment>
            ))}
            {!isLoading && !isError && filteredTransactions.length === 0 && (
              <tr>
                <td colSpan={5}>
                  <EmptyState
                    icon="🧾"
                    title="No transactions yet"
                    description="Add your first credit card transaction to start tracking your spending and payment due dates."
                    action={
                      <Button className="btn btn-primary" onClick={openModal}>
                        + Add Transaction
                      </Button>
                    }
                  />
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );
  }

  function renderTransactionModal() {
    if (!isModalOpen) return null;
    return (
      <Dialog open onClose={closeModal} title="Credit card transaction" surface="custom" overlayClassName="cct-modal-overlay">
        <dialog open className="cct-modal cct-modal-wide">
          <div className="cct-modal-header">
            <h3>{editingTransactionId ? "Edit Credit Card Transaction" : "Add Credit Card Transaction"}</h3>
            <ModalCloseButton onClick={closeModal} label={`Close ${editingTransactionId ? "Edit Credit Card Transaction" : "Add Credit Card Transaction"}`} />
          </div>
          <form className="cct-modal-form" onSubmit={onSubmit}>
            <div className="cct-form-grid">
              <div className="form-group cct-span-2">
                <label htmlFor="credit-transactions-form-card-id" className="label">Credit Card</label>
                <Select id="credit-transactions-form-card-id" className="input" value={formCardId} onChange={(e) => {
                  setFormCardId(e.target.value);
                  applyCardSchedule(e.target.value, formDate);
                }} required>
                  {sortedCards.map((card) => (
                    <option key={card.id} value={card.id}>
                      {card.cardName} ••{card.last4Digit}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="form-group">
                <label htmlFor="credit-transactions-form-date" className="label">Transaction Date</label>
                <Input id="credit-transactions-form-date"
                  type="date"
                  className="input"
                  value={formDate}
                  onChange={(e) => {
                    setFormDate(e.target.value);
                    applyCardSchedule(formCardId, e.target.value);
                  }}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="credit-transactions-form-payment-due" className="label">Payment Due Date</label>
                <Input id="credit-transactions-form-payment-due" type="date" className="input" value={formPaymentDue} onChange={(e) => setFormPaymentDue(e.target.value)} />
              </div>
              <div className="cct-statement-period">
                <div className="form-group">
                  <label htmlFor="credit-transactions-form-statement-month" className="label">Statement Month</label>
                  <Select id="credit-transactions-form-statement-month"
                    className="input"
                    value={formStatementMonth}
                    onChange={(e) => setFormStatementMonth(e.target.value)}
                    required
                  >
                    {MONTHS.map((month, idx) => (
                      <option key={month} value={idx + 1}>
                        {month}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="form-group">
                  <label htmlFor="credit-transactions-form-statement-year" className="label">Statement Year</label>
                  <Select id="credit-transactions-form-statement-year"
                    className="input"
                    value={formStatementYear}
                    onChange={(e) => setFormStatementYear(e.target.value)}
                    required
                  >
                    {STATEMENT_YEARS.map((year) => <option key={year} value={year}>{year}</option>)}
                  </Select>
                </div>
              </div>
              {formSchedule ? (
                <div className="cct-card-schedule cct-span-2">
                  <p>{formCard?.cardName} schedule: <strong>{MONTHS[formSchedule.statementMonth - 1]} {formSchedule.statementYear}</strong>
                    {" · Due "}{formatDate(formSchedule.paymentDueDate.toISOString(), 0)}</p>
                  <p>Changing the card or transaction date uses this schedule. You can override it to match your bank statement.</p>
                  {!matchesCardSchedule ? (
                    <Button type="button" className="btn btn-secondary" onClick={() => applyCardSchedule(formCardId, formDate)}>
                      Use card schedule
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <div className="form-group cct-span-2">
                <label htmlFor="credit-transactions-form-subject" className="label">Subject</label>
                <Input id="credit-transactions-form-subject"
                  type="text"
                  className="input"
                  placeholder="e.g., Grocery shopping"
                  value={formSubject}
                  onChange={(e) => setFormSubject(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="credit-transactions-form-amount" className="label">Amount ($)</label>
                <NumericCalculatorInput id="credit-transactions-form-amount"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={formAmount}
                  onValueChange={setFormAmount}
                  required
                />
              </div>
              <MutationErrorSummary
                error={createTransaction.error || updateTransaction.error}
                onReload={async () => {
                  closeModal();
                  await refetch();
                }}
              />
            </div>
            <div className="cct-modal-actions">
              {editingTransactionId ? (
                <Button
                  type="button"
                  className="btn btn-danger cct-modal-delete"
                  onClick={() => confirmDeleteTransaction(editingTransactionId)}
                  disabled={deleteTransaction.isPending || updateTransaction.isPending}
                >
                  {deletingTransactionIds.includes(editingTransactionId) ? "Deleting..." : "Delete"}
                </Button>
              ) : null}
              <Button type="button" className="btn btn-ghost" onClick={closeModal}>
                Cancel
              </Button>
              <Button
                type="submit"
                className="btn btn-primary"
                disabled={createTransaction.isPending || updateTransaction.isPending}
              >
                {getTransactionSubmitLabel()}
              </Button>
            </div>
          </form>
        </dialog>
      </Dialog>
    );
  }

  function renderAccountingModal() {
    if (!isAccountingModalOpen || !accountingTarget) return null;
    return (
      <Dialog open onClose={closeAccountingModal} title="Account for transaction" surface="custom" overlayClassName="cct-modal-overlay">
        <dialog open className="cct-modal">
          <div className="cct-modal-header">
            <h3>Deduct Credit Transaction</h3>
            <ModalCloseButton onClick={closeAccountingModal} label="Close Deduct Credit Transaction" />
          </div>
          <form className="cct-modal-form" onSubmit={onSubmitDeduct}>
            <div className="cct-form-grid">
              <div className="form-group cct-span-2">
                <label className="label" htmlFor="credit-accounting-reference">Reference</label>
                <output id="credit-accounting-reference" className="input cct-reference-input">
                  {accountingTarget.subject} • {formatCurrency(accountingTarget.amountCents)}
                </output>
              </div>
              <div className="form-group cct-span-2">
                <label htmlFor="credit-transactions-deduct-account-id" className="label">Bank Account</label>
                <Select id="credit-transactions-deduct-account-id"
                  className="input"
                  value={deductAccountId}
                  onChange={(e) => {
                    const nextAccountId = e.target.value;
                    setDeductAccountId(nextAccountId);
                    const nextBudgetId = (budgets.data ?? []).find((budget) => budget.accountId === nextAccountId)?.id || "";
                    setDeductBudgetId(nextBudgetId);
                  }}
                  required
                >
                  <option value="" disabled>Select account</option>
                  {(bankAccounts.data ?? []).map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="form-group cct-span-2">
                <label htmlFor="credit-transactions-deduct-budget-id" className="label">Sub Account</label>
                <Select id="credit-transactions-deduct-budget-id"
                  className="input"
                  value={deductBudgetId}
                  onChange={(e) => setDeductBudgetId(e.target.value)}
                  required
                >
                  <option value="" disabled>Select sub account</option>
                  {filteredBudgets.map((budget) => (
                    <option key={budget.id} value={budget.id}>
                      {budget.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="cct-accounting-flow-label cct-span-2">
                <span>Optional destination</span>
                <small>Creates the matching credit entry. Nest uses the workspace default when configured.</small>
              </div>
              <div className="form-group cct-span-2">
                <label htmlFor="credit-transactions-deduct-destination-account-id" className="label">Destination Account</label>
                <Select id="credit-transactions-deduct-destination-account-id"
                  className="input"
                  value={deductDestinationAccountId}
                  onChange={(event) => {
                    const nextAccountId = event.target.value;
                    setDeductDestinationAccountId(nextAccountId);
                    setDeductDestinationBudgetId(
                      (budgets.data ?? []).find((budget) => budget.accountId === nextAccountId)?.id ?? "",
                    );
                  }}
                >
                  <option value="">Use workspace default</option>
                  {(bankAccounts.data ?? []).map((account) => (
                    <option key={account.id} value={account.id}>{account.name}</option>
                  ))}
                </Select>
              </div>
              {deductDestinationAccountId ? (
                <div className="form-group cct-span-2">
                  <label htmlFor="credit-transactions-deduct-destination-budget-id" className="label">Destination Sub Account</label>
                  <Select id="credit-transactions-deduct-destination-budget-id"
                    className="input"
                    value={deductDestinationBudgetId}
                    onChange={(event) => setDeductDestinationBudgetId(event.target.value)}
                    required
                  >
                    <option value="" disabled>Select destination sub account</option>
                    {filteredDestinationBudgets.map((budget) => (
                      <option key={budget.id} value={budget.id}>{budget.name}</option>
                    ))}
                  </Select>
                </div>
              ) : null}
            </div>
            <div className="cct-modal-actions">
              <Button type="button" className="btn btn-ghost" onClick={closeAccountingModal}>
                Cancel
              </Button>
              <Button type="submit" className="btn btn-primary" disabled={accountCreditTxn.isPending}>
                {accountCreditTxn.isPending ? "Saving..." : "Deduct"}
              </Button>
            </div>
          </form>
        </dialog>
      </Dialog>
    );
  }

  function renderReceivableModal() {
    if (!isReceivableModalOpen || !receivableTarget) return null;
    return (
      <Dialog open onClose={closeReceivableModal} title="Create receivable" surface="custom" overlayClassName="cct-modal-overlay">
        <dialog open className="cct-modal cct-receivable-modal">
          <div className="cct-modal-header">
            <h3>Create Receivable</h3>
            <ModalCloseButton onClick={closeReceivableModal} label="Close Create Receivable" />
          </div>
          <form className="cct-modal-form cct-receivable-form" onSubmit={onSubmitReceivable}>
            <div className="cct-form-grid cct-receivable-grid">
              <div className="form-group cct-span-2 cct-receivable-reference">
                <label className="label" htmlFor="credit-receivable-reference">Reference</label>
                <output id="credit-receivable-reference" className="input cct-reference-input">
                  {receivableTarget.subject}
                </output>
              </div>
              <div className="form-group cct-receivable-title">
                <label htmlFor="credit-transactions-receivable-title" className="label">Title</label>
                <Input id="credit-transactions-receivable-title" className="input" type="text" value={receivableTitle} onChange={(e) => setReceivableTitle(e.target.value)} required />
              </div>
              <div className="form-group cct-receivable-amount">
                <label htmlFor="credit-transactions-receivable-amount" className="label">Amount ($)</label>
                <NumericCalculatorInput id="credit-transactions-receivable-amount" step="0.01" min="0.01" value={receivableAmount} onValueChange={setReceivableAmount} required />
              </div>
              <div className="form-group cct-receivable-date">
                <label htmlFor="credit-transactions-receivable-date" className="label">Receivable Date</label>
                <Input id="credit-transactions-receivable-date" className="input" type="date" value={receivableDate} onChange={(e) => setReceivableDate(e.target.value)} required />
              </div>
              <div className="form-group cct-receivable-txn-date">
                <label htmlFor="credit-transactions-receivable-txn-date" className="label">Txn Date</label>
                <Input id="credit-transactions-receivable-txn-date" className="input" type="date" value={receivableTxnDate} onChange={(e) => setReceivableTxnDate(e.target.value)} />
              </div>
              <label className="form-group cct-cross-workspace-toggle">
                <Input
                  type="checkbox"
                  checked={useCrossWorkspaceReceivableSource}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setUseCrossWorkspaceReceivableSource(checked);
                    if (!checked) {
                      setReceivableSourceWorkspaceId("");
                      setReceivableSourceAccountId("");
                      setReceivableSourceBudgetId("");
                    }
                  }}
                />
                Deduct from another workspace
              </label>
              {useCrossWorkspaceReceivableSource && (
                <>
                  <div className="form-group cct-receivable-source-workspace">
                    <label htmlFor="credit-transactions-receivable-source-workspace-id" className="label">Deduction Workspace</label>
                    <Select id="credit-transactions-receivable-source-workspace-id"
                      className="input"
                      value={receivableSourceWorkspaceId}
                      onChange={(e) => {
                        setReceivableSourceWorkspaceId(e.target.value);
                        setReceivableSourceAccountId("");
                        setReceivableSourceBudgetId("");
                      }}
                      required
                    >
                      <option value="">Select workspace</option>
                      {workspacesForReceivableSource.map((workspace) => (
                        <option key={workspace.id} value={workspace.id}>
                          {workspace.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="form-group cct-receivable-source-account">
                    <label htmlFor="credit-transactions-receivable-source-account-id" className="label">Bank Account</label>
                    <Select id="credit-transactions-receivable-source-account-id"
                      className="input"
                      value={receivableSourceAccountId}
                      onChange={(e) => {
                        const nextAccountId = e.target.value;
                        setReceivableSourceAccountId(nextAccountId);
                        const nextBudgetId =
                          (receivableSourceBudgets.data ?? []).find((budget) => budget.accountId === nextAccountId)?.id || "";
                        setReceivableSourceBudgetId(nextBudgetId);
                      }}
                      disabled={!receivableSourceWorkspaceId || receivableSourceAccounts.isLoading}
                      required
                    >
                      <option value="">Select account</option>
                      {(receivableSourceAccounts.data ?? []).map((account) => (
                        <option key={account.id} value={account.id}>
                          {account.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="form-group cct-receivable-source-budget">
                    <label htmlFor="credit-transactions-receivable-source-budget-id" className="label">Sub Account</label>
                    <Select id="credit-transactions-receivable-source-budget-id"
                      className="input"
                      value={receivableSourceBudgetId}
                      onChange={(e) => {
                        const budgetId = e.target.value;
                        setReceivableSourceBudgetId(budgetId);
                        const selectedBudget = receivableBudgetsById.get(budgetId);
                        if (selectedBudget) {
                          setReceivableSourceAccountId(selectedBudget.accountId);
                        }
                      }}
                      disabled={
                        !receivableSourceWorkspaceId ||
                        !receivableSourceAccountId ||
                        receivableSourceBudgets.isLoading
                      }
                      required
                    >
                      <option value="">Select sub account</option>
                      {filteredReceivableSourceBudgets.map((budget) => (
                        <option key={budget.id} value={budget.id}>
                          {budget.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                </>
              )}
              <MarkdownEditor
                className="form-group cct-span-2"
                label="Notes"
                value={receivableNotes}
                onChange={setReceivableNotes}
                placeholder="Write notes in Markdown"
                calculator
              />
            </div>
            <div className="cct-modal-actions">
              <Button type="button" className="btn btn-ghost" onClick={closeReceivableModal}>
                Cancel
              </Button>
              <Button type="submit" className="btn btn-primary" disabled={accountCreditTxn.isPending}>
                {accountCreditTxn.isPending ? "Saving..." : "Create Receivable"}
              </Button>
            </div>
          </form>
        </dialog>
      </Dialog>
    );
  }

  return (
    <div className="cct-container">
      {renderCardPicker()}
      {renderCardRail()}
      {renderPeriodFilters()}
      {renderStatementSummary()}
      {renderActions()}
      {renderSmartReviewSummary()}
      {renderTransactionTable()}
      {renderTransactionModal()}
      {renderAccountingModal()}
      {renderReceivableModal()}
    </div>
  );
}
