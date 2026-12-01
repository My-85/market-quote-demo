window.createReplayCalendar = function ({
  openButton,
  dialog,
  onChoose,
  onLive
}) {
  const find = selector => dialog.querySelector(selector);
  const title = find("[data-month]");
  const grid = find("[data-days]");
  const count = find("[data-count]");
  const back = find("[data-back]");
  const next = find("[data-next]");
  const now = find("[data-now]");
  const close = find("[data-close]");
  const live = find("[data-live]");
  const formatter = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });

  let available = new Set();
  let changes = new Map();
  let selected = "";
  let shown;
  let minMonth;
  let maxMonth;

  function today() {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date()).map(p => [p.type, p.value])
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function monthOf(date) {
    return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
  }

  function monthKey(month) {
    return `${String(Math.floor(month / 12)).padStart(4, "0")}-${String(
      month % 12 + 1
    ).padStart(2, "0")}`;
  }

  function utcDate(year, month, day) {
    const date = new Date(0);
    date.setUTCFullYear(year, month, day);
    return date;
  }

  function render() {
    const current = today();
    const months = [...available].map(monthOf);
    const currentMonth = monthOf(current);
    minMonth = maxMonth = currentMonth;
    for (const month of months) {
      minMonth = Math.min(minMonth, month);
      maxMonth = Math.max(maxMonth, month);
    }

    const key = monthKey(shown);
    const year = Math.floor(shown / 12);
    const month = shown % 12;
    const leading = (utcDate(year, month, 1).getUTCDay() + 6) % 7;
    const length = utcDate(year, month + 1, 0).getUTCDate();
    const fragment = document.createDocumentFragment();
    const focusedDate = grid.contains(document.activeElement)
      ? document.activeElement.dataset.date
      : null;
    let restoreFocus;
    let total = 0;

    title.textContent = `${year}年${month + 1}月`;
    back.disabled = shown <= minMonth;
    next.disabled = shown >= maxMonth;

    for (let i = 0; i < leading; i++) {
      const blank = document.createElement("span");
      blank.setAttribute("aria-hidden", "true");
      fragment.append(blank);
    }

    for (let day = 1; day <= length; day++) {
      const date = `${key}-${String(day).padStart(2, "0")}`;
      const button = document.createElement("button");
      const exists = available.has(date);
      const value = changes.get(date);
      const known = Number.isFinite(value);
      const percent = known ? `${value > 0 ? "+" : ""}${value.toFixed(2)}%` : "—";
      const label = `${date}，${exists ? "可回看" : "暂无回看"}`;

      button.type = "button";
      button.dataset.date = date;
      button.disabled = !exists;
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-pressed", String(date === selected));
      if (date === current) button.setAttribute("aria-current", "date");
      button.title = exists ? `${label}，${percent}` : label;

      const dayText = document.createElement("span");
      dayText.textContent = String(day);
      button.append(dayText);

      if (exists) {
        total++;
        const changeText = document.createElement("span");
        changeText.textContent = percent;
        if (known) {
          const direction = value > 0 ? "up" : value < 0 ? "down" : "flat";
          button.classList.add(direction);

        }
        button.append(document.createTextNode(" "), changeText);
      }

      if (date === focusedDate && exists) restoreFocus = button;
      fragment.append(button);
    }

    grid.replaceChildren(fragment);
    count.textContent = String(total);
    if (restoreFocus) restoreFocus.focus({ preventScroll: true });
  }

  grid.style.display = "grid";
  grid.style.gridTemplateColumns = "repeat(7, minmax(0, 1fr))";

  for (const button of [openButton, back, next, now, close, live]) {
    button.type = "button";
  }

  openButton.addEventListener("click", () => {
    if (dialog.open) return;
    shown = monthOf(selected || today());
    render();
    dialog.showModal();
  });

  back.addEventListener("click", () => {
    shown = Math.max(minMonth, Math.min(maxMonth, shown - 1));
    render();
  });

  next.addEventListener("click", () => {
    shown = Math.min(maxMonth, Math.max(minMonth, shown + 1));
    render();
  });

  now.addEventListener("click", () => {
    shown = monthOf(today());
    render();
  });

  grid.addEventListener("click", event => {
    const button = event.target.closest("button[data-date]");
    if (!button || !grid.contains(button) || button.disabled) return;
    dialog.close();
    onChoose(button.dataset.date);
  });

  live.addEventListener("click", () => {
    dialog.close();
    onLive();
  });

  close.addEventListener("click", () => dialog.close());

  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    ) {
      dialog.close();
    }
  });

  dialog.addEventListener("close", () => {
    if (!dialog.open) openButton.focus({ preventScroll: true });
  });

  function update(days, nextChanges, nextSelected) {
    available = new Set(days);
    changes = nextChanges || new Map();
    selected = nextSelected || "";
    openButton.textContent = selected
      ? `历史复盘 · ${selected}`
      : "历史复盘";
    if (!dialog.open || shown === undefined) {
      shown = monthOf(selected || today());
    }
    if(dialog.open)render();
  }

  update([], new Map(), "");
  return { update };
};
