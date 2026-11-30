function tencentNumber(value) {
    if (typeof value !== "string" && typeof value !== "number") return null;

    const text = String(value).trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
        return null;
    }

    const number = Number(text);
    return Number.isFinite(number) ? number : null;
}

function tencentPrice(value) {
    const number = tencentNumber(value);
    return number !== null && number > 0 ? number : null;
}

function tencentQuantity(value) {
    const number = tencentNumber(value);
    return number !== null && number >= 0 ? number : null;
}

function tencentSymbol(symbol) {
    if (typeof symbol !== "string" || !/^(?:sh|sz|bj)\d{6}$/.test(symbol)) {
        throw new Error("证券代码格式无效");
    }
    return symbol;
}

function tencentValidDateTime(year, month, day, hour = 0, minute = 0, second = 0) {
    if (
        year < 1900 || year > 9999 ||
        month < 1 || month > 12 ||
        day < 1 || day > 31 ||
        hour < 0 || hour > 23 ||
        minute < 0 || minute > 59 ||
        second < 0 || second > 59
    ) {
        return false;
    }

    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day &&
        date.getUTCHours() === hour &&
        date.getUTCMinutes() === minute &&
        date.getUTCSeconds() === second
    );
}

function tencentDate(value, compact = false) {
    if (typeof value !== "string") throw new Error("日期格式无效");

    const match = compact
        ? /^(\d{4})(\d{2})(\d{2})$/.exec(value)
        : /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);

    if (!match || !tencentValidDateTime(+match[1], +match[2], +match[3])) {
        throw new Error("日期格式无效");
    }

    return `${match[1]}-${match[2]}-${match[3]}`;
}

function tencentQuoteTime(value) {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value || "");
    if (
        !match ||
        !tencentValidDateTime(
            +match[1], +match[2], +match[3],
            +match[4], +match[5], +match[6]
        )
    ) {
        throw new Error("行情时间无效");
    }

    return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}+08:00`;
}

function tencentAsOf(value) {
    let instant;

    if (value === null) {
        instant = Date.now();
    } else {
        const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);

        if (
            !match ||
            !tencentValidDateTime(
                +match[1], +match[2], +match[3],
                +(match[4] || 0), +(match[5] || 0), +(match[6] || 0)
            )
        ) {
            throw new Error("asof 时间无效");
        }

        const zone = match[8] || "+08:00";
        if (zone !== "Z") {
            const hours = +zone.slice(1, 3);
            const minutes = +zone.slice(4, 6);
            if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) {
                throw new Error("asof 时区无效");
            }
        }

        const normalized =
            `${match[1]}-${match[2]}-${match[3]}T` +
            `${match[4] || "00"}:${match[5] || "00"}:${match[6] || "00"}` +
            `${match[7] || ""}${zone}`;

        instant = Date.parse(normalized);
        if (!Number.isFinite(instant)) throw new Error("asof 时间无效");
    }

    const shanghai = new Date(instant + 8 * 60 * 60 * 1000);
    return {
        date: shanghai.toISOString().slice(0, 10),
        minute: shanghai.getUTCHours() * 60 + shanghai.getUTCMinutes()
    };
}

async function tencentText(url, signal, encoding = "gb18030") {
    const response = await fetch(url, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
    });

    if (!response.ok) {
        throw new Error(`行情请求失败：HTTP ${response.status}`);
    }

    const bytes = await response.arrayBuffer();
    const received_ms = Date.now();
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);

    return { text, received_ms };
}

async function tencentData(url, symbol, signal) {
    const { text } = await tencentText(url, signal, "utf-8");
    const payload = JSON.parse(text);

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("行情响应格式无效");
    }

    if (
        payload.code !== undefined &&
        tencentNumber(payload.code) !== 0
    ) {
        throw new Error("行情服务返回错误");
    }

    if (
        !payload.data ||
        typeof payload.data !== "object" ||
        Array.isArray(payload.data)
    ) {
        throw new Error("行情响应数据无效");
    }

    if (!Object.prototype.hasOwnProperty.call(payload.data, symbol)) {
        throw new Error("未找到该证券");
    }

    const data = payload.data[symbol];
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("行情响应数据无效");
    }

    return data;
}

async function getQuote(symbol, signal) {
    tencentSymbol(symbol);

    const { text, received_ms } = await tencentText(
        `https://qt.gtimg.cn/q=${encodeURIComponent(symbol)}`,
        signal
    );

    // 仅解析赋值文本，不执行远端代码。
    const match = /^\s*v_([A-Za-z0-9_]+)\s*=\s*"([^"\r\n]*)"\s*;\s*$/.exec(text);
    if (!match) throw new Error("行情响应格式无效");

    if (
        (match[1] === symbol && match[2] === "") ||
        match[1] === "pv_none_match"
    ) {
        throw new Error("未找到该证券");
    }

    if (match[1] !== symbol) throw new Error("行情证券代码不匹配");

    const fields = match[2].split("~");
    if (fields[2] !== symbol.slice(2)) {
        throw new Error("行情证券代码不匹配");
    }

    const source_time = tencentQuoteTime(fields[30]);
    const last_price = tencentPrice(fields[3]);
    const open = tencentPrice(fields[5]);
    const high = tencentPrice(fields[33]);
    const low = tencentPrice(fields[34]);

    const amountParts = (fields[35] || "").split("/");
    let amount_yuan = tencentQuantity(amountParts[2]);

    if (amount_yuan === null) {
        const amount_wan = tencentQuantity(fields[37]);
        const converted = amount_wan === null ? null : amount_wan * 10000;
        amount_yuan = converted !== null && Number.isFinite(converted)
            ? converted
            : null;
    }

    const levels = start => Array.from({ length: 5 }, (_, index) => ({
        price: tencentPrice(fields[start + index * 2]),
        qty: tencentQuantity(fields[start + index * 2 + 1])
    }));

    return {
        symbol,
        name: fields[1] || "",
        isIndex: fields[61] === "ZS",
        source_time,
        last_price,
        received_ms,
        event_id: `${symbol}:${fields[30]}`,
        mode: "live",
        qty_unit: "手",
        daily: [open, high, low, last_price].every(value => value !== null)
            ? {
                date: source_time.slice(0, 10),
                open,
                high,
                low,
                close: last_price
            }
            : null,
        stats: {
            change: tencentNumber(fields[31]),
            change_pct: tencentNumber(fields[32]),
            upper: tencentPrice(fields[47]),
            lower: tencentPrice(fields[48]),
            open,
            high,
            low,
            prev: tencentPrice(fields[4]),
            volume_lots: tencentQuantity(fields[6]),
            amount_yuan,
            amplitude_pct: tencentNumber(fields[43]),
            turnover_pct: tencentNumber(fields[38]),
            market_cap_yi: tencentNumber(fields[45]),
            float_cap_yi: tencentNumber(fields[44]),
            shares: tencentNumber(fields[73]),
            float_shares: tencentNumber(fields[72]),
            pb: tencentNumber(fields[46]),
            pe_ttm: tencentNumber(fields[39])
        },
        bids: levels(9),
        asks: levels(19)
    };
}

async function json(url, signal) {
    const request = new URL(url, 'https://local.invalid');
    const route = /^\/api\/(candles|intraday)\/((?:sh|sz|bj)\d{6})\/?$/.exec(
        request.pathname
    );

    if (!route) throw new Error("不支持的行情路径或证券代码");

    const [, kind, symbol] = route;
    tencentSymbol(symbol);
    const asof = tencentAsOf(request.searchParams.get("asof"));

    if (kind === "intraday") {
        const result = await tencentData(
            `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(symbol)}`,
            symbol,
            signal
        );

        if (
            !result.data ||
            typeof result.data !== "object" ||
            !Array.isArray(result.data.data)
        ) {
            throw new Error("分时响应格式无效");
        }

        const date = tencentDate(result.data.date, true);
        if (date !== asof.date) return { points: [], warning: "行情源暂缺该交易日的分钟记录" };

        const points = new Map();

        for (const row of result.data.data) {
            if (typeof row !== "string") {
                throw new Error("分时记录格式无效");
            }

            const fields = row.trim().split(/\s+/);
            if (!/^\d{4}$/.test(fields[0])) {
                throw new Error("分时时间格式无效");
            }

            const hour = +fields[0].slice(0, 2);
            const minute = +fields[0].slice(2, 4);
            if (hour > 23 || minute > 59) {
                throw new Error("分时时间无效");
            }

            const totalMinutes = hour * 60 + minute;
            const trading =
                (totalMinutes >= 570 && totalMinutes <= 690) ||
                (totalMinutes >= 780 && totalMinutes <= 900);

            if (!trading || totalMinutes > asof.minute) continue;

            if (tencentPrice(fields[1]) === null) continue;
            points.set(totalMinutes, {
                minute: `${fields[0].slice(0, 2)}:${fields[0].slice(2, 4)}`,
                price: tencentPrice(fields[1])
            });
        }

        return {
            points: [...points.entries()]
                .sort(([a], [b]) => a - b)
                .map(([, point]) => point)
        };
    }

    const result = await tencentData(
        `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,75,`,
        symbol,
        signal
    );

    // 只使用不复权 day，不回退到 qfqday 或 hfqday。
    if (!Array.isArray(result.day)) {
        throw new Error("日线响应格式无效");
    }

    const today = tencentAsOf(null).date;
    const cutoff = asof.date < today ? asof.date : today;
    const bars = new Map();

    for (const row of result.day) {
        if (!Array.isArray(row) || row.length < 5) {
            throw new Error("日线记录格式无效");
        }

        const date = tencentDate(row[0]);
        if (date > cutoff) continue;

        if (!row.slice(1,5).every(v => tencentPrice(v) !== null)) continue;
        bars.set(date, {
            date,
            open: tencentPrice(row[1]),
            close: tencentPrice(row[2]),
            high: tencentPrice(row[3]),
            volume: tencentQuantity(row[5]),
            low: tencentPrice(row[4])
        });
    }

    return {
        bars: [...bars.values()].sort((a, b) => a.date.localeCompare(b.date))
    };
}
