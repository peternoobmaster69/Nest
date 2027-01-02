import assert from "node:assert/strict";
import test from "node:test";
import { createCreditTransactionsHarness, cardFixture, creditFixture, creditResponse } from "./credit-transactions-page-harness.mjs";

const { ui, fixtures, requests, setUrl, show, loaded } = await createCreditTransactionsHarness();
const lastFilter = () => requests.filter(({ url }) => url.pathname === "/api/credit-transactions").at(-1)?.url.searchParams;
const expectFilter = async fields => ui.waitFor(() => {
  for (const [name, value] of Object.entries(fields)) assert.equal(lastFilter()?.get(name), value);
});
const selectYear = (view, year) => {
  ui.fireEvent.click(view.getByRole("button", { name: "Statement year", exact: true }));
  const years = ui.within(view.getByRole("group", { name: "Statement years" }));
  const target = years.getByRole("checkbox", { name: String(year), exact: true });
  if (!target.checked) ui.fireEvent.click(target);
  for (const checkbox of years.getAllByRole("checkbox", { checked: true })) {
    if (checkbox !== target) ui.fireEvent.click(checkbox);
  }
  ui.fireEvent.click(years.getByRole("button", { name: "Done", exact: true }));
};
const cardTrigger = view => view.container.querySelector(".cct-mobile-card-trigger");
const cardOptions = view => ui.within(view.getByRole("group", { name: "Credit cards" }));

for (const [month, expected, label] of [["all", null, "All months"], ["-1", null, "All months"], ["1", "1", "Jan 2026"], ["12", "12", "Dec 2026"], ["13", "10", "Oct 2026"], ["bad", "10", "Oct 2026"]]) {
  test(`URL statement month ${month} uses the supported period or the current-month fallback`, async () => {
    document.cookie = "nest_credit_tx_month=2026-03; Path=/";
    setUrl(`cardId=card-one&month=${month}&year=2026`);
    const view = show();
    await loaded(view);
    await expectFilter({ month: expected, year: "2026" });
    assert.equal(view.getByRole("button", { name: "Statement month", exact: true }).textContent, label);
  });
}

for (const [saved, month, year] of [["all", null, "2026"], ["2025-all", null, "2025"], ["2026-01", "1", "2026"], ["2025-12", "12", "2025"], ["2026-13", "10", "2026"], ["2019-05", "10", "2026"], ["11", "10", "2026"], ["bad", "10", "2026"]]) {
  test(`saved statement period ${saved} is restored only when valid`, async () => {
    document.cookie = `nest_credit_tx_month=${saved}; Path=/`;
    document.cookie = "nest_credit_tx_card=card-two; Path=/";
    setUrl("");
    const view = show([cardFixture(), cardFixture({ id: "card-two", cardName: "Travel card" })]);
    await loaded(view);
    await expectFilter({ cardId: "card-two", month, year });
    assert.ok(ui.within(cardTrigger(view)).getByText("Travel card"));
  });
}

test("URL filters take precedence over saved card, month, year and unaccounted preferences", async () => {
  document.cookie = "nest_credit_tx_card=card-two; Path=/";
  document.cookie = "nest_credit_tx_month=2024-05; Path=/";
  sessionStorage.setItem("nest:view:credit-transactions:unaccounted", "true");
  setUrl("cardId=card-one&month=2&year=2025&unaccounted=0");
  const view = show([cardFixture(), cardFixture({ id: "card-two", cardName: "Travel card" })]);
  await loaded(view);
  await expectFilter({ cardId: "card-one", month: "2", year: "2025" });
  assert.equal(view.getByRole("checkbox", { name: "Unaccounted only" }).checked, false);
  assert.ok(ui.within(cardTrigger(view)).getByText("Daily card"));
  assert.match(document.cookie, /nest_credit_tx_card=card-one/);
});

for (const year of ["2019", "2101", "bad"]) {
  test(`invalid statement year ${year} and a removed card fall back to the current year and all cards`, async () => {
    setUrl(`cardId=removed&year=${year}&unaccounted=true`);
    const view = show();
    await loaded(view);
    await expectFilter({ cardId: "all", year: "2026" });
    assert.ok(ui.within(cardTrigger(view)).getByText("All cards"));
    assert.equal(view.getByRole("checkbox", { name: "Unaccounted only" }).checked, true);
  });
}

test("the mobile card picker selects a card, persists it, handles failed logos and returns to all cards", async () => {
  const view = show([cardFixture(), cardFixture({ id: "card-two", cardName: "Travel card", bankName: null })]);
  await loaded(view);
  ui.fireEvent.error(cardTrigger(view).querySelector("img"));
  assert.ok(!cardTrigger(view).querySelector("img"));
  ui.fireEvent.click(cardTrigger(view));
  assert.equal(cardTrigger(view).getAttribute("aria-expanded"), "true");
  assert.ok(!view.queryByRole("searchbox"));
  assert.equal(cardOptions(view).getByRole("button", { name: /Daily card/ }).getAttribute("aria-pressed"), "true");
  ui.fireEvent.click(cardOptions(view).getByRole("button", { name: /Travel card/ }));
  await expectFilter({ cardId: "card-two" });
  assert.equal(cardTrigger(view).getAttribute("aria-expanded"), "false");
  assert.match(cardTrigger(view).textContent, /Travel cardCard ••1234/);
  assert.match(document.cookie, /nest_credit_tx_card=card-two/);
  ui.fireEvent.click(cardTrigger(view));
  ui.fireEvent.click(cardOptions(view).getByRole("button", { name: /All cards/ }));
  await expectFilter({ cardId: "all" });
  assert.match(cardTrigger(view).textContent, /All cards2 cards/);
  ui.fireEvent.click(cardTrigger(view));
  assert.equal(cardOptions(view).getByRole("button", { name: /All cards/ }).getAttribute("aria-pressed"), "true");
  ui.fireEvent.click(cardTrigger(view));
  assert.ok(!view.queryByRole("group"));
});

test("card search matches name, bank and final digits, reports no results, and clears after selection", async () => {
  const cards = [cardFixture(), ...Array.from({ length: 6 }, (_, i) => cardFixture({ id: `card-${i + 2}`, cardName: `Travel ${i}`, bankName: i ? null : "OCBC", last4Digit: String(7000 + i) }))];
  const view = show(cards);
  await loaded(view);
  ui.fireEvent.click(cardTrigger(view));
  const search = view.getByRole("searchbox", { name: "Search cards" });
  for (const query of ["Travel 0", "ocbc", "7000"]) {
    ui.fireEvent.change(search, { target: { value: query } });
    assert.equal(cardOptions(view).getAllByRole("button").length, 1);
    assert.match(cardOptions(view).getByRole("button").textContent, /Travel 0/);
  }
  ui.fireEvent.error(cardOptions(view).getByRole("button").querySelector("img"));
  assert.ok(!cardOptions(view).getByRole("button").querySelector("img"));
  ui.fireEvent.change(search, { target: { value: "missing" } });
  assert.ok(view.getByText("No matching cards."));
  assert.equal(cardOptions(view).queryAllByRole("button").length, 0);
  ui.fireEvent.change(search, { target: { value: "Travel 0" } });
  ui.fireEvent.click(cardOptions(view).getByRole("button"));
  await expectFilter({ cardId: "card-2" });
  ui.fireEvent.click(cardTrigger(view));
  assert.equal(view.getByRole("searchbox").value, "");
  assert.equal(cardOptions(view).getAllByRole("button").length, 8);
});

test("the month picker lists months with their year, shows due-date urgency and closes the card picker", async () => {
  fixtures.set("GET /api/credit-transactions/payment-due", ({ url }) => Response.json({ availableYears: [2026], availableMonths: [9, 10, 11, 12], months: url.searchParams.get("year") === "2026"
    ? [{ statementMonth: 9, paymentDueDate: "2026-10-13" }, { statementMonth: 10, paymentDueDate: "2026-10-20" }]
    : [] }));
  const view = show();
  await loaded(view);
  const month = view.getByRole("button", { name: "Statement month", exact: true });
  assert.equal(view.getByRole("button", { name: "Statement year", exact: true }).textContent, "2026");
  assert.equal(view.queryByLabelText("Statement Year"), null);
  await ui.waitFor(() => assert.equal(month.classList.contains("is-due-later"), true));
  ui.fireEvent.click(cardTrigger(view));
  ui.fireEvent.click(month);
  assert.ok(!view.queryByRole("group", { name: "Credit cards" }));
  const months = ui.within(view.getByRole("group", { name: "Statement months" }));
  assert.deepEqual(months.getAllByRole("button").slice(0, 4).map(option => option.textContent), ["All months", "Dec 2026", "Nov 2026", "Oct 2026"]);
  assert.equal(months.getByRole("button", { name: "Sep 2026, payment due" }).classList.contains("is-due-soon"), true);
  assert.equal(months.getByRole("button", { name: "Oct 2026, payment due" }).classList.contains("is-due-later"), true);
  assert.equal(months.getByRole("button", { name: "Oct 2026, payment due" }).getAttribute("aria-pressed"), "true");
  assert.equal(months.queryByRole("button", { name: "Sep 2025" }), null);
  ui.fireEvent.click(months.getByRole("button", { name: "Sep 2026, payment due" }));
  await expectFilter({ month: "9", year: "2026" });
  assert.equal(month.getAttribute("aria-expanded"), "false");
  assert.equal(month.classList.contains("is-due-soon"), true);
  ui.fireEvent.click(month);
  ui.fireEvent.click(cardTrigger(view));
  assert.ok(!view.queryByRole("group", { name: "Statement months" }));
  ui.fireEvent.click(month);
  ui.fireEvent.click(view.getByRole("button", { name: "All months" }));
  await expectFilter({ month: null, year: "2026" });
  assert.equal(month.textContent, "All months");
  assert.equal(month.classList.contains("is-due-soon"), false);
  assert.equal(month.classList.contains("is-due-later"), false);
  assert.match(document.cookie, /nest_credit_tx_month=2026-all/);
});

test("the year selector bounds the month picker and loads due dates for the selected year", async () => {
  const view = show();
  await loaded(view);
  const month = view.getByRole("button", { name: "Statement month", exact: true });
  selectYear(view, "2023");
  await expectFilter({ month: null, year: "2023" });
  ui.fireEvent.click(month);
  const months = ui.within(view.getByRole("group", { name: "Statement months" }));
  assert.equal(months.getAllByRole("button").length, 13);
  ui.fireEvent.click(months.getByRole("button", { name: "Dec 2023" }));
  await expectFilter({ month: "12", year: "2023" });
  assert.equal(month.textContent, "Dec 2023");
  assert.deepEqual(requests.filter(({ url }) => url.pathname === "/api/credit-transactions/payment-due").map(({url}) => url.searchParams.get("year")), ["2026", "2023"]);
});

test("picker dismissal respects inside clicks, outside clicks and Escape", async () => {
  const view = show();
  await loaded(view);
  for (const trigger of [cardTrigger(view), view.getByRole("button", { name: "Statement month", exact: true }), view.getByRole("button", { name: "Statement year", exact: true })]) {
    ui.fireEvent.click(trigger);
    ui.fireEvent.pointerDown(view.getByRole("group"));
    ui.fireEvent.keyDown(document, { key: "Tab" });
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    ui.fireEvent.keyDown(document, { key: "Escape" });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    ui.fireEvent.click(trigger);
    ui.fireEvent.pointerDown(document.body);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
  }
});

test("mobile filters use native buttons and restore keyboard focus after selection or Escape", async () => {
  const view = show([cardFixture(), cardFixture({ id: "card-two", cardName: "Travel card" })]);
  await loaded(view);
  for (const { getTrigger, groupName, choiceName, key, filter } of [
    { getTrigger: () => cardTrigger(view), groupName: "Credit cards", choiceName: /Travel card/, key: "{Enter}", filter: { cardId: "card-two" } },
    { getTrigger: () => view.getByRole("button", { name: "Statement month", exact: true }), groupName: "Statement months", choiceName: "Dec 2026", key: " ", filter: { month: "12", year: "2026" } },
  ]) {
    const trigger = getTrigger();
    trigger.focus();
    await ui.user.keyboard("{Enter}");
    const group = view.getByRole("group", { name: groupName });
    assert.equal(group.tagName, "FIELDSET");
    const choice = ui.within(group).getByRole("button", { name: choiceName });
    assert.equal(choice.tagName, "BUTTON");
    choice.focus();
    await ui.user.keyboard(key);
    await expectFilter(filter);
    assert.equal(view.queryByRole("group", { name: groupName }), null);
    assert.equal(document.activeElement, trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    await ui.user.keyboard("{Enter}");
    ui.within(view.getByRole("group", { name: groupName })).getAllByRole("button")[0].focus();
    await ui.user.keyboard("{Escape}");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, trigger);
  }
});

test("desktop card and month rails navigate, center selected filters and update overflow controls", async t => {
  const view = show([cardFixture(), cardFixture({ id: "card-two", cardName: "Travel card" })]);
  await loaded(view);
  const rail = view.container.querySelector(".cct-card-bar");
  Object.defineProperties(rail, { clientWidth: { configurable: true, value: 400 }, scrollWidth: { configurable: true, value: 1000 } });
  const scrollBy = t.mock.method(rail, "scrollBy", () => {});
  const scrollTo = t.mock.method(rail, "scrollTo", () => {});
  ui.fireEvent.scroll(rail);
  assert.equal(view.getByRole("button", { name: "Show previous cards" }).disabled, true);
  assert.equal(view.getByRole("button", { name: "Show more cards" }).disabled, false);
  ui.fireEvent.click(view.getByRole("button", { name: "Show more cards" }));
  assert.equal(scrollBy.mock.calls[0].arguments[0].left, 288);
  rail.scrollLeft = 600;
  ui.fireEvent.scroll(rail);
  assert.equal(view.getByRole("button", { name: "Show more cards" }).disabled, true);
  ui.fireEvent.click(view.getByRole("button", { name: "Show previous cards" }));
  assert.equal(scrollBy.mock.calls[1].arguments[0].left, -288);
  ui.fireEvent.click(ui.within(rail).getByRole("button", { name: /Travel card/ }));
  await expectFilter({ cardId: "card-two" });
  assert.ok(scrollTo.mock.callCount() > 0);
  ui.fireEvent.error(rail.querySelector("img"));
  assert.ok(rail.querySelector(".cct-card-chip-icon"));
  ui.fireEvent.click(view.getByRole("button", { name: /All Cards/ }));
  await expectFilter({ cardId: "all" });
  const months = view.container.querySelector(".cct-month-tabs");
  months.scrollLeft = 15;
  ui.fireEvent.scroll(months);
  assert.equal(months.parentElement.classList.contains("is-scrolled"), true);
  const tabs = () => ui.within(months).getAllByRole("button").map(tab => tab.textContent);
  assert.deepEqual([tabs()[0], ...tabs().slice(-3)], ["Jan 2026", "Oct 2026", "Nov 2026", "Dec 2026"]);
  assert.equal(ui.within(months).getByRole("button", { name: "Oct 2026" }).getAttribute("aria-pressed"), "true");
  selectYear(view, "2025");
  ui.fireEvent.click(await ui.within(months).findByRole("button", { name: "Dec 2025" }));
  await expectFilter({ month: "12", year: "2025" });
  assert.match(document.cookie, /nest_credit_tx_month=2025-12/);
  ui.fireEvent.click(view.getByRole("button", { name: "All", exact: true }));
  await expectFilter({ month: null, year: "2025" });
  assert.equal(ui.within(months).queryByRole("button", { pressed: true }), null);
  selectYear(view, "2024");
  await ui.waitFor(() => assert.equal(tabs()[0], "Jan 2024"));
  assert.equal(tabs().length, 12);
  ui.fireEvent.click(ui.within(months).getByRole("button", { name: "Jan 2024" }));
  await expectFilter({ month: "1", year: "2024" });
});

test("a statement reached across the year boundary labels dates from the other calendar year", async () => {
  fixtures.set("GET /api/credit-transactions", creditResponse([
    creditFixture({ id: "next-year", subject: "Cafe", transactionDate: "2026-01-03T00:00:00.000Z", statementMonth: 12, statementYear: 2025 }),
    creditFixture({ id: "same-year", subject: "Year-end dinner", transactionDate: "2025-12-30T00:00:00.000Z", statementMonth: 12, statementYear: 2025 }),
  ]));
  setUrl("cardId=card-one&month=1&year=2026");
  const view = show();
  await loaded(view);
  const months = ui.within(view.container.querySelector(".cct-month-tabs"));
  selectYear(view, "2025");
  ui.fireEvent.click(await months.findByRole("button", { name: "Dec 2025" }));
  await expectFilter({ month: "12", year: "2025" });
  assert.equal(view.getByRole("button", { name: "Statement month", exact: true }).textContent, "Dec 2025");
  await ui.waitFor(() => assert.deepEqual([...view.container.querySelectorAll(".cct-tx-day")].map(node => node.textContent), ["3 Jan 2026", "30 Dec"]));
});

test("all-card counts and the picker remain usable when every transaction is already accounted", async () => {
  fixtures.set("GET /api/credit-transactions", creditResponse([creditFixture({ isAllocated: true })]));
  setUrl("cardId=all&month=all&year=2030");
  const view = show();
  await loaded(view);
  assert.match(cardTrigger(view).textContent, /1 card/);
  assert.ok(!cardTrigger(view).querySelector(".cct-mobile-card-count"));
  ui.fireEvent.click(cardTrigger(view));
  assert.ok(!view.getByRole("group").querySelector(".cct-mobile-card-count"));
  await expectFilter({ month: null, year: "2030" });
});


test("month pickers contain only months with transactions, including paid statements without a due indicator", async () => {
  fixtures.set("GET /api/credit-transactions/payment-due", { availableYears: [2026], availableMonths: [3, 10], months: [{ statementMonth: 10, paymentDueDate: "2026-10-20" }] });
  const view = show();
  await loaded(view);
  const rail = ui.within(view.container.querySelector(".cct-month-tabs"));
  await ui.waitFor(() => assert.deepEqual(rail.getAllByRole("button").map(button => button.textContent), ["Mar 2026", "Oct 2026"]));
  ui.fireEvent.click(view.getByRole("button", { name: "Statement month", exact: true }));
  const months = ui.within(view.getByRole("group", { name: "Statement months" }));
  assert.deepEqual(months.getAllByRole("button").map(button => button.textContent), ["All months", "Oct 2026", "Mar 2026"]);
  ui.fireEvent.click(months.getByRole("button", { name: "Mar 2026", exact: true }));
  await expectFilter({ month: "3", year: "2026" });
});

test("styled year selection keeps All months within that year and updates the available months", async () => {
  setUrl("cardId=card-one&month=all&year=2026");
  fixtures.set("GET /api/credit-transactions/payment-due", ({ url }) => Response.json({ availableYears: [2026, 2025], availableMonths: url.searchParams.get("year") === "2025" ? [2, 12] : [10], months: [] }));
  const view = show();
  await loaded(view);
  const year = view.getByRole("button", { name: "Statement year", exact: true });
  assert.equal(year.classList.contains("cct-mobile-period-trigger"), true);
  selectYear(view, 2025);
  await expectFilter({ month: null, year: "2025" });
  assert.equal(year.textContent, "2025");
  assert.equal(document.activeElement, year);
  assert.equal(view.getByRole("button", { name: "Statement month", exact: true }).textContent, "All months");
  assert.match(document.cookie, /nest_credit_tx_month=2025-all/);
  const rail = ui.within(view.container.querySelector(".cct-month-tabs"));
  await ui.waitFor(() => assert.deepEqual(rail.getAllByRole("button").map(button => button.textContent), ["Feb 2025", "Dec 2025"]));
});

test("changing card removes empty months and clears a month that has no transactions for that card", async () => {
  fixtures.set("GET /api/credit-transactions/payment-due", ({ url }) => Response.json({ availableYears: [2026, 2025], availableMonths: url.searchParams.get("cardId") === "card-two" ? [3] : [10], months: [] }));
  const view = show([cardFixture(), cardFixture({ id: "card-two", cardName: "Travel card" })]);
  await loaded(view);
  ui.fireEvent.click(cardTrigger(view));
  ui.fireEvent.click(cardOptions(view).getByRole("button", { name: /Travel card/ }));
  await expectFilter({ cardId: "card-two", month: null, year: "2026" });
  const rail = ui.within(view.container.querySelector(".cct-month-tabs"));
  assert.deepEqual(rail.getAllByRole("button").map(button => button.textContent), ["Mar 2026"]);
  selectYear(view, 2025);
  await expectFilter({ cardId: "card-two", month: null, year: "2025" });
});

test("no transactions shows neither month buttons nor a year selector", async () => {
  fixtures.set("GET /api/credit-transactions/payment-due", { availableYears: [], availableMonths: [], months: [] });
  const view = show();
  await loaded(view);
  await expectFilter({ month: null, year: "2026" });
  assert.equal(view.container.querySelector(".cct-month-tabs").children.length, 0);
  ui.fireEvent.click(view.getByRole("button", { name: "Statement month", exact: true }));
  assert.deepEqual(ui.within(view.getByRole("group", { name: "Statement months" })).getAllByRole("button").map(button => button.textContent), ["All months"]);
  assert.equal(view.queryByRole("button", { name: "Statement year", exact: true }), null);
});


test("year options exclude empty years and an empty current year falls back to the latest populated year", async () => {
  setUrl("cardId=card-one&month=all&year=2027");
  fixtures.set("GET /api/credit-transactions/payment-due", ({ url }) => Response.json({ availableYears: [2026, 2024], availableMonths: url.searchParams.get("year") === "2027" ? [] : [10], months: [] }));
  const view = show();
  await loaded(view);
  await expectFilter({ month: null, year: "2026" });
  const year = view.getByRole("button", { name: "Statement year", exact: true });
  ui.fireEvent.click(year);
  const options = ui.within(view.getByRole("group", { name: "Statement years" }));
  assert.deepEqual(options.getAllByRole("checkbox").map(input => input.closest("label").textContent), ["2026", "2024"]);
  ui.fireEvent.click(options.getByRole("checkbox", { name: "2024" }));
  await expectFilter({ month: null, year: null, years: "2026,2024" });
});


test("year checkboxes combine selected years, keep their months distinct, and close with Done", async () => {
  fixtures.set("GET /api/credit-transactions/payment-due", ({ url }) => Response.json({ availableYears: [2026, 2025], availableMonths: [10], months: [{ statementMonth: 10, paymentDueDate: `${url.searchParams.get("year")}-11-02` }] }));
  const view = show();
  await loaded(view);
  const trigger = view.getByRole("button", { name: "Statement year", exact: true });
  trigger.focus();
  await ui.user.keyboard("{Enter}");
  const options = ui.within(view.getByRole("group", { name: "Statement years" }));
  assert.equal(options.getByRole("checkbox", { name: "2026" }).disabled, true);
  options.getByRole("checkbox", { name: "2025" }).focus();
  await ui.user.keyboard(" ");
  await expectFilter({ year: null, years: "2026,2025", month: null });
  assert.equal(trigger.textContent, "2 years");
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.match(document.cookie, /nest_credit_tx_years=2026%2C2025/);
  const rail = ui.within(view.container.querySelector(".cct-month-tabs"));
  await ui.waitFor(() => assert.deepEqual(rail.getAllByRole("button").map(button => button.textContent), ["Oct 2025", "Oct 2026"]));
  ui.fireEvent.click(options.getByRole("button", { name: "Done" }));
  assert.equal(document.activeElement, trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  ui.fireEvent.click(rail.getByRole("button", { name: "Oct 2025" }));
  await expectFilter({ year: "2025", years: null, month: "10" });
  ui.fireEvent.click(view.getByRole("button", { name: "All", exact: true }));
  await expectFilter({ year: null, years: "2026,2025", month: null });
  ui.fireEvent.click(trigger);
  ui.fireEvent.click(ui.within(view.getByRole("group", { name: "Statement years" })).getByRole("checkbox", { name: "2026" }));
  await expectFilter({ year: "2025", years: null, month: null });
  assert.equal(ui.within(view.getByRole("group", { name: "Statement years" })).getByRole("checkbox", { name: "2025" }).disabled, true);
  await ui.user.keyboard("{Escape}");
  assert.equal(document.activeElement, trigger);
});

test("multi-year preferences restore together and explicit URL years take priority", async () => {
  document.cookie = "nest_credit_tx_years=2026%2C2025; Path=/";
  document.cookie = "nest_credit_tx_month=2026-all; Path=/";
  setUrl("");
  const view = show();
  await loaded(view);
  await expectFilter({ years: "2026,2025", year: null, month: null });
  assert.equal(view.getByRole("button", { name: "Statement year", exact: true }).textContent, "2 years");
});

test("URL year selections override saved years and reject malformed year lists", async () => {
  document.cookie = "nest_credit_tx_years=2026%2C2025; Path=/";
  setUrl("cardId=card-one&month=all&years=2024,2023");
  const view = show();
  await loaded(view);
  await expectFilter({ years: "2024,2023", year: null, month: null });
});
