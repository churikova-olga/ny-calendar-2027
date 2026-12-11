import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { Telegraf, Markup } from "telegraf";
import cron from "node-cron";

if (!process.env.BOT_TOKEN) {
  console.error("Ошибка: не задан BOT_TOKEN в файле .env");
  process.exit(1);
}

const bot = new Telegraf(process.env.BOT_TOKEN);
const TIMEZONE = process.env.TIMEZONE || "Europe/Belgrade";

const ENTRIES_PATH = path.resolve("data/entries.json");
const STATE_PATH = path.resolve("state.json");

const RPS_MOVES = {
  rock: { label: "🪨 Камень", beats: "scissors" },
  scissors: { label: "✂️ Ножницы", beats: "paper" },
  paper: { label: "📄 Бумага", beats: "rock" },
};

function escapeHtml(str = "") {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function getTodayKey(timeZone = TIMEZONE) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function loadData() {
  const raw = await fs.readFile(ENTRIES_PATH, "utf-8");
  return JSON.parse(raw);
}

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_PATH, "utf-8");
    return JSON.parse(raw);
  } catch {
    return {
      userChatId: process.env.TARGET_CHAT_ID
        ? String(process.env.TARGET_CHAT_ID).trim()
        : null,
      lastSentDate: null,
      activePuzzleDate: null,
      introStep: null,
      rpsWins: 0,
    };
  }
}

async function saveState(state) {
  await fs.writeFile(STATE_PATH, JSON.stringify(state, null, 2), "utf-8");
}

function formatDayMessage(dateKey, entry) {
  const parts = [];
  if (entry.tag) parts.push(`<b>${escapeHtml(entry.tag)}</b>`);
  parts.push(`🗓 <code>${escapeHtml(dateKey)}</code>`);
  if (entry.title) parts.push(`\n<b>${escapeHtml(entry.title)}</b>`);
  if (entry.text) parts.push(`\n${escapeHtml(entry.text)}`);
  if (entry.puzzle) parts.push(`\n\n<i>Напиши ответ одним словом в чат.</i>`);
  return parts.join("\n");
}

function buildDayKeyboard(dateKey, entry) {
  const rows = [];

  if (Array.isArray(entry.choices) && entry.choices.length > 0) {
    const choiceButtons = entry.choices.map((choice, idx) =>
      Markup.button.callback(
        choice.label || `Вариант ${idx + 1}`,
        `choice:${dateKey}:${idx}`,
      ),
    );
    for (let i = 0; i < choiceButtons.length; i += 2) {
      rows.push(choiceButtons.slice(i, i + 2));
    }
  }

  if (entry.spoiler) {
    rows.push([
      Markup.button.callback(
        entry.spoiler.buttonText || "Открыть бонус",
        `spoiler:${dateKey}`,
      ),
    ]);
  }

  return rows.length > 0 ? Markup.inlineKeyboard(rows) : undefined;
}

function buildRpsKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback("🪨 Камень", "rps:rock"),
      Markup.button.callback("✂️ Ножницы", "rps:scissors"),
      Markup.button.callback("📄 Бумага", "rps:paper"),
    ],
  ]);
}

async function sendRichMessage(chatId, text, imagePathStr, keyboard) {
  if (imagePathStr) {
    const imagePath = path.resolve(imagePathStr);
    let hasImage = true;
    try {
      await fs.access(imagePath);
    } catch {
      hasImage = false;
      console.warn(`Файл изображения не найден: ${imagePath}`);
    }

    if (hasImage && text.length <= 950) {
      await bot.telegram.sendPhoto(
        chatId,
        { source: imagePath },
        {
          caption: text,
          parse_mode: "HTML",
          ...keyboard,
        },
      );
      return;
    }

    if (hasImage) {
      await bot.telegram.sendPhoto(chatId, { source: imagePath });
    }
  }

  await bot.telegram.sendMessage(chatId, text, {
    parse_mode: "HTML",
    ...keyboard,
  });
}

async function sendDayEntry(chatId, dateKey) {
  const data = await loadData();
  const entry = data.days?.[dateKey];

  if (!entry) {
    await bot.telegram.sendMessage(
      chatId,
      `На <code>${escapeHtml(
        dateKey,
      )}</code> запись пока не добавлена — но сюрприз в разработке!`,
      { parse_mode: "HTML" },
    );
    return false;
  }

  const keyboard = buildDayKeyboard(dateKey, entry);
  const formattedText = formatDayMessage(dateKey, entry);

  await sendRichMessage(chatId, formattedText, entry.image, keyboard);

  if (entry.puzzle) {
    const state = await loadState();
    state.activePuzzleDate = dateKey;
    await saveState(state);
  }

  return true;
}

bot.start(async (ctx) => {
  const data = await loadData();
  const state = await loadState();

  if (!state.userChatId) {
    state.userChatId = String(ctx.chat.id);
    await saveState(state);
  }

  const welcome = data.welcome || {};
  const targetDate = welcome.targetDate || "2027-01-01";
  const text = [
    welcome.title ? `<b>${escapeHtml(welcome.title)}</b>` : null,
    welcome.text ? `\n${escapeHtml(welcome.text)}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const hasIntro = Boolean(data.introQuest?.step1);
  const button = hasIntro
    ? Markup.button.callback(
        data.introQuest.startButtonText || "Начать квест",
        "intro:step1",
      )
    : Markup.button.callback(
        welcome.buttonText || "Открыть первый день",
        `open:${targetDate}`,
      );

  await sendRichMessage(
    ctx.chat.id,
    text || "С Новым годом! Календарь запущен.",
    welcome.image,
    Markup.inlineKeyboard([button]),
  );
});

bot.action(/^open:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  const dateKey = ctx.match[1];
  await ctx.answerCbQuery();
  await sendDayEntry(ctx.chat.id, dateKey);
});

bot.action(/^choice:(\d{4}-\d{2}-\d{2}):(\d+)$/, async (ctx) => {
  const dateKey = ctx.match[1];
  const idx = Number(ctx.match[2]);
  const data = await loadData();
  const choice = data.days?.[dateKey]?.choices?.[idx];

  await ctx.answerCbQuery();
  if (!choice) {
    return ctx.reply("Вариант не найден.");
  }

  const responseText = choice.reply || "Выбор сделан!";
  await sendRichMessage(
    ctx.chat.id,
    `👉 <b>${escapeHtml(choice.label || "Выбор")}:</b>\n${escapeHtml(
      responseText,
    )}`,
    choice.image,
  );
});

bot.action(/^spoiler:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  const dateKey = ctx.match[1];
  const data = await loadData();
  const spoiler = data.days?.[dateKey]?.spoiler;

  await ctx.answerCbQuery();
  if (!spoiler?.content) {
    return ctx.reply("Бонуса на этот день нет.");
  }

  await sendRichMessage(
    ctx.chat.id,
    `🎁 ${escapeHtml(spoiler.content)}`,
    spoiler.image,
  );
});

// Обработчики новогоднего мини-квеста
bot.action("intro:step1", async (ctx) => {
  const data = await loadData();
  const step1 = data.introQuest?.step1;
  await ctx.answerCbQuery();
  if (!step1) return;

  const rows = [];
  if (Array.isArray(step1.choices) && step1.choices.length > 0) {
    const btns = step1.choices.map((c, i) =>
      Markup.button.callback(
        c.label || `Вариант ${i + 1}`,
        `intro:choice:${i}`,
      ),
    );
    for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  }
  rows.push([
    Markup.button.callback(step1.nextButtonText || "Далее", "intro:step2"),
  ]);

  await sendRichMessage(
    ctx.chat.id,
    step1.text,
    step1.image,
    Markup.inlineKeyboard(rows),
  );
});

bot.action(/^intro:choice:(\d+)$/, async (ctx) => {
  const idx = Number(ctx.match[1]);
  const data = await loadData();
  const choice = data.introQuest?.step1?.choices?.[idx];
  await ctx.answerCbQuery();
  if (!choice) return;

  await sendRichMessage(
    ctx.chat.id,
    `🐾 ${escapeHtml(choice.reply || "Принято!")}`,
    choice.image,
  );
});

bot.action("intro:step2", async (ctx) => {
  const data = await loadData();
  const step2 = data.introQuest?.step2;
  await ctx.answerCbQuery();
  if (!step2) return;

  const state = await loadState();
  state.introStep = "step2";
  await saveState(state);

  await sendRichMessage(ctx.chat.id, step2.text, step2.image);
});

bot.action(/^rps:(rock|scissors|paper)$/, async (ctx) => {
  const playerMove = ctx.match[1];
  const data = await loadData();
  const rps = data.introQuest?.rps;
  await ctx.answerCbQuery();
  if (!rps) return;

  const state = await loadState();
  const winsNeeded = rps.winsNeeded || 2;
  let wins = Number(state.rpsWins || 0);

  const keys = Object.keys(RPS_MOVES);
  const botMove = keys[Math.floor(Math.random() * keys.length)];

  let outcomeLine = "";
  if (playerMove === botMove) {
    outcomeLine = `🤝 <b>Ничья!</b> Оба выбрали ${
      RPS_MOVES[playerMove].label
    }. ${escapeHtml(rps.drawComment || "")}`;
  } else if (RPS_MOVES[playerMove].beats === botMove) {
    wins += 1;
    outcomeLine = `✅ <b>Твой ход выиграл!</b> Ты: ${
      RPS_MOVES[playerMove].label
    }, Лаки: ${RPS_MOVES[botMove].label}.\n${escapeHtml(rps.winComment || "")}`;
  } else {
    outcomeLine = `❌ <b>Раунд за Лаки!</b> Ты: ${
      RPS_MOVES[playerMove].label
    }, Лаки: ${RPS_MOVES[botMove].label}.\n${escapeHtml(
      rps.loseComment || "",
    )}`;
  }

  if (wins >= winsNeeded) {
    state.introStep = null;
    state.rpsWins = 0;
    await saveState(state);

    const targetDate = rps.targetDate || "2027-01-01";
    await sendRichMessage(
      ctx.chat.id,
      `${outcomeLine}\n\n${rps.successText || "Допуск получен!"}`,
      rps.winImage || rps.image,
      Markup.inlineKeyboard([
        Markup.button.callback(
          rps.unlockButtonText || "Открыть первый день",
          `open:${targetDate}`,
        ),
      ]),
    );
  } else {
    state.rpsWins = wins;
    await saveState(state);

    await ctx.reply(
      `${outcomeLine}\n\nПобед: <b>${wins} / ${winsNeeded}</b>. Следующий ход:`,
      {
        parse_mode: "HTML",
        ...buildRpsKeyboard(),
      },
    );
  }
});

bot.command("today", async (ctx) => {
  await sendDayEntry(ctx.chat.id, getTodayKey());
});

bot.command("day", async (ctx) => {
  const dateKey = ctx.message.text.trim().split(/\s+/)[1];
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return ctx.reply("Формат: /day ГГГГ-ММ-ДД (например, /day 2027-01-02)");
  }
  await sendDayEntry(ctx.chat.id, dateKey);
});

bot.command("testdate", async (ctx) => {
  const dateKey = ctx.message.text.trim().split(/\s+/)[1];
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return ctx.reply("Формат: /testdate ГГГГ-ММ-ДД");
  }
  await sendDayEntry(ctx.chat.id, dateKey);
});

// Проверка текстового ответа на загадку со словом
bot.on("text", async (ctx) => {
  const text = ctx.message.text?.trim();
  if (!text || text.startsWith("/")) return;

  const state = await loadState();
  const data = await loadData();

  if (state.introStep === "step2") {
    const step2 = data.introQuest?.step2;
    const validAnswers = Array.isArray(step2?.answers)
      ? step2.answers.map((a) => String(a).trim().toLowerCase())
      : [];

    if (validAnswers.includes(text.toLowerCase())) {
      const hasRps = Boolean(data.introQuest?.rps);
      state.introStep = hasRps ? "rps" : null;
      state.rpsWins = 0;
      await saveState(state);

      if (hasRps) {
        const rps = data.introQuest.rps;
        const okText = step2.successText || "Пароль принят!";
        await sendRichMessage(
          ctx.chat.id,
          `${okText}\n\n${rps.text || "Выбирай ход:"}`,
          rps.image,
          buildRpsKeyboard(),
        );
      } else {
        const targetDate = step2.targetDate || "2027-01-01";
        await sendRichMessage(
          ctx.chat.id,
          step2.successText || "Допуск получен!",
          step2.winImage,
          Markup.inlineKeyboard([
            Markup.button.callback(
              step2.unlockButtonText || "Открыть первый день",
              `open:${targetDate}`,
            ),
          ]),
        );
      }
    } else {
      const hint = step2?.hint ? ` Подсказка: ${escapeHtml(step2.hint)}` : "";
      await ctx.reply(`🤔 Не тот пароль!${hint}`, { parse_mode: "HTML" });
    }
    return;
  }

  if (state.introStep === "rps") {
    await ctx.reply(
      "🐾 Сейчас идёт игра с Лаки — выбери ход кнопкой под сообщением!",
    );
    return;
  }

  if (!state.activePuzzleDate) return;

  const puzzle = data.days?.[state.activePuzzleDate]?.puzzle;
  if (!puzzle) return;

  const normalizedInput = text.toLowerCase();
  const validAnswers = Array.isArray(puzzle.answers)
    ? puzzle.answers.map((a) => String(a).trim().toLowerCase())
    : [];

  if (validAnswers.includes(normalizedInput)) {
    state.activePuzzleDate = null;
    await saveState(state);

    await sendRichMessage(
      ctx.chat.id,
      `✅ ${escapeHtml(puzzle.reward || "Точно в цель! Слово угадано.")}`,
      puzzle.image,
    );
  } else {
    const hintText = puzzle.hint
      ? `Мимо! Подсказка: ${escapeHtml(puzzle.hint)}`
      : "Пока не то слово — попробуй ещё раз!";
    await ctx.reply(`🤔 ${hintText}`, { parse_mode: "HTML" });
  }
});

async function runDailyDigest() {
  const state = await loadState();
  const chatId = state.userChatId || process.env.TARGET_CHAT_ID;
  if (!chatId) return;

  const today = getTodayKey();
  if (today === "2027-01-01") return;
  if (state.lastSentDate === today) return;

  const sent = await sendDayEntry(chatId, today);
  if (sent) {
    state.lastSentDate = today;
    await saveState(state);
  }
}

cron.schedule(
  "0 9 * * *", // Ежедневная рассылка в 09:00 по местному времени
  async () => {
    await runDailyDigest();
  },
  { timezone: TIMEZONE },
);

bot.launch();
console.log("NY Calendar bot running...");

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
// import "dotenv/config";
// import fs from "node:fs/promises";
// import path from "node:path";
// import { Telegraf, Markup } from "telegraf";
// import cron from "node-cron";

// if (!process.env.BOT_TOKEN) {
//   console.error("Ошибка: не задан BOT_TOKEN в файле .env");
//   process.exit(1);
// }

// const bot = new Telegraf(process.env.BOT_TOKEN);
// const TIMEZONE = process.env.TIMEZONE || "Europe/Belgrade";

// const ENTRIES_PATH = path.resolve("data/entries.json");
// const STATE_PATH = path.resolve("state.json");

// function escapeHtml(str = "") {
//   return String(str)
//     .replaceAll("&", "&amp;")
//     .replaceAll("<", "&lt;")
//     .replaceAll(">", "&gt;");
// }

// function getTodayKey(timeZone = TIMEZONE) {
//   return new Intl.DateTimeFormat("en-CA", {
//     timeZone,
//     year: "numeric",
//     month: "2-digit",
//     day: "2-digit",
//   }).format(new Date());
// }

// async function loadData() {
//   const raw = await fs.readFile(ENTRIES_PATH, "utf-8");
//   return JSON.parse(raw);
// }

// async function loadState() {
//   try {
//     const raw = await fs.readFile(STATE_PATH, "utf-8");
//     return JSON.parse(raw);
//   } catch {
//     return {
//       userChatId: process.env.TARGET_CHAT_ID
//         ? String(process.env.TARGET_CHAT_ID).trim()
//         : null,
//       lastSentDate: null,
//       activePuzzleDate: null,
//       introStep: null,
//       rpsWins: 0,
//     };
//   }
// }

// async function saveState(state) {
//   await fs.writeFile(STATE_PATH, JSON.stringify(state, null, 2), "utf-8");
// }

// function formatDayMessage(dateKey, entry) {
//   const parts = [];
//   if (entry.tag) parts.push(`<b>${escapeHtml(entry.tag)}</b>`);
//   parts.push(`🗓 <code>${escapeHtml(dateKey)}</code>`);
//   if (entry.title) parts.push(`\n<b>${escapeHtml(entry.title)}</b>`);
//   if (entry.text) parts.push(`\n${escapeHtml(entry.text)}`);
//   if (entry.puzzle) parts.push(`\n\n<i>Напиши ответ одним словом в чат.</i>`);
//   return parts.join("\n");
// }

// function buildDayKeyboard(dateKey, entry) {
//   const rows = [];

//   if (Array.isArray(entry.choices) && entry.choices.length > 0) {
//     const choiceButtons = entry.choices.map((choice, idx) =>
//       Markup.button.callback(
//         choice.label || `Вариант ${idx + 1}`,
//         `choice:${dateKey}:${idx}`,
//       ),
//     );
//     // Раскладываем по 2 кнопки в ряд
//     for (let i = 0; i < choiceButtons.length; i += 2) {
//       rows.push(choiceButtons.slice(i, i + 2));
//     }
//   }

//   if (entry.spoiler) {
//     rows.push([
//       Markup.button.callback(
//         entry.spoiler.buttonText || "Открыть бонус",
//         `spoiler:${dateKey}`,
//       ),
//     ]);
//   }

//   return rows.length > 0 ? Markup.inlineKeyboard(rows) : undefined;
// }

// async function sendDayEntry(chatId, dateKey) {
//   const data = await loadData();
//   const entry = data.days?.[dateKey];

//   if (!entry) {
//     await bot.telegram.sendMessage(
//       chatId,
//       `На <code>${escapeHtml(
//         dateKey,
//       )}</code> запись пока не добавлена — но сюрприз в разработке!`,
//       { parse_mode: "HTML" },
//     );
//     return false;
//   }

//   const keyboard = buildDayKeyboard(dateKey, entry);
//   const formattedText = formatDayMessage(dateKey, entry);

//   if (entry.image) {
//     const imagePath = path.resolve(entry.image);
//     let hasImage = true;
//     try {
//       await fs.access(imagePath);
//     } catch {
//       hasImage = false;
//       console.warn(`Файл изображения не найден: ${imagePath}`);
//     }

//     if (hasImage && formattedText.length <= 950) {
//       await bot.telegram.sendPhoto(
//         chatId,
//         { source: imagePath },
//         {
//           caption: formattedText,
//           parse_mode: "HTML",
//           ...keyboard,
//         },
//       );
//     } else if (hasImage) {
//       await bot.telegram.sendPhoto(chatId, { source: imagePath });
//       await bot.telegram.sendMessage(chatId, formattedText, {
//         parse_mode: "HTML",
//         ...keyboard,
//       });
//     } else {
//       await bot.telegram.sendMessage(chatId, formattedText, {
//         parse_mode: "HTML",
//         ...keyboard,
//       });
//     }
//   } else {
//     await bot.telegram.sendMessage(chatId, formattedText, {
//       parse_mode: "HTML",
//       ...keyboard,
//     });
//   }

//   // Если в карточке есть загадка на угадывание слова — включаем режим ожидания ответа
//   if (entry.puzzle) {
//     const state = await loadState();
//     state.activePuzzleDate = dateKey;
//     await saveState(state);
//   }

//   return true;
// }

// bot.start(async (ctx) => {
//   // В bot.start заменяем кнопку на запуск мини-квеста (если introQuest задан):

//   const data = await loadData();
//   const state = await loadState();

//   if (!state.userChatId) {
//     state.userChatId = String(ctx.chat.id);
//     await saveState(state);
//   }

//   const welcome = data.welcome || {};
//   const targetDate = welcome.targetDate || "2027-01-01";
//   const text = [
//     welcome.title ? `<b>${escapeHtml(welcome.title)}</b>` : null,
//     welcome.text ? `\n${escapeHtml(welcome.text)}` : null,
//   ]
//     .filter(Boolean)
//     .join("\n");
//   const hasIntro = Boolean(data.introQuest?.step1);
//   await ctx.reply(text || "С Новым годом! Календарь запущен.", {
//     parse_mode: "HTML",
//     ...Markup.inlineKeyboard([
//       hasIntro
//         ? Markup.button.callback(
//             data.introQuest.startButtonText || "Начать квест",
//             "intro:step1",
//           )
//         : Markup.button.callback(
//             welcome.buttonText || "Открыть первый день",
//             `open:${targetDate}`,
//           ),
//     ]),
//   });
// });

// bot.action(/^open:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
//   const dateKey = ctx.match[1];
//   await ctx.answerCbQuery();
//   await sendDayEntry(ctx.chat.id, dateKey);
// });

// bot.action(/^choice:(\d{4}-\d{2}-\d{2}):(\d+)$/, async (ctx) => {
//   const dateKey = ctx.match[1];
//   const idx = Number(ctx.match[2]);
//   const data = await loadData();
//   const choice = data.days?.[dateKey]?.choices?.[idx];

//   await ctx.answerCbQuery();
//   if (!choice) {
//     return ctx.reply("Вариант не найден.");
//   }

//   const responseText = choice.reply || "Выбор сделан!";
//   await ctx.reply(
//     `👉 <b>${escapeHtml(choice.label || "Выбор")}:</b>\n${escapeHtml(
//       responseText,
//     )}`,
//     {
//       parse_mode: "HTML",
//     },
//   );
// });

// bot.action(/^spoiler:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
//   const dateKey = ctx.match[1];
//   const data = await loadData();
//   const spoilerText = data.days?.[dateKey]?.spoiler?.content;

//   await ctx.answerCbQuery();
//   if (!spoilerText) {
//     return ctx.reply("Бонуса на этот день нет.");
//   }

//   await ctx.reply(`🎁 ${escapeHtml(spoilerText)}`, { parse_mode: "HTML" });
// });

// bot.command("today", async (ctx) => {
//   await sendDayEntry(ctx.chat.id, getTodayKey());
// });

// bot.command("day", async (ctx) => {
//   const dateKey = ctx.message.text.trim().split(/\s+/)[1];
//   if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
//     return ctx.reply("Формат: /day ГГГГ-ММ-ДД (например, /day 2027-01-02)");
//   }
//   await sendDayEntry(ctx.chat.id, dateKey);
// });

// bot.command("testdate", async (ctx) => {
//   const dateKey = ctx.message.text.trim().split(/\s+/)[1];
//   if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
//     return ctx.reply("Формат: /testdate ГГГГ-ММ-ДД");
//   }
//   await sendDayEntry(ctx.chat.id, dateKey);
// });

// // Проверка текстового ответа на загадку со словом
// bot.on("text", async (ctx) => {
//   const text = ctx.message.text?.trim();
//   if (!text || text.startsWith("/")) return;

//   const state = await loadState();
//   const data = await loadData();

//   if (state.introStep === "step2") {
//     const step2 = data.introQuest?.step2;
//     const validAnswers = Array.isArray(step2?.answers)
//       ? step2.answers.map((a) => String(a).trim().toLowerCase())
//       : [];

//     if (validAnswers.includes(text.toLowerCase())) {
//       const hasRps = Boolean(data.introQuest?.rps);
//       state.introStep = hasRps ? "rps" : null;
//       state.rpsWins = 0;
//       await saveState(state);

//       if (hasRps) {
//         const rps = data.introQuest.rps;
//         const okText = step2.successText || "Пароль принят!";
//         await ctx.reply(`${okText}\n\n${rps.text || "Выбирай ход:"}`, {
//           parse_mode: "HTML",
//           ...buildRpsKeyboard(),
//         });
//       } else {
//         const targetDate = step2.targetDate || "2027-01-01";
//         await ctx.reply(step2.successText || "Допуск получен!", {
//           parse_mode: "HTML",
//           ...Markup.inlineKeyboard([
//             Markup.button.callback(
//               step2.unlockButtonText || "Открыть первый день",
//               `open:${targetDate}`,
//             ),
//           ]),
//         });
//       }
//     } else {
//       const hint = step2?.hint ? ` Подсказка: ${escapeHtml(step2.hint)}` : "";
//       await ctx.reply(`🤔 Не тот пароль!${hint}`, { parse_mode: "HTML" });
//     }
//     return;
//   }

//   if (!state.activePuzzleDate) return;

//   const puzzle = data.days?.[state.activePuzzleDate]?.puzzle;
//   if (!puzzle) return;

//   const normalizedInput = text.toLowerCase();
//   const validAnswers = Array.isArray(puzzle.answers)
//     ? puzzle.answers.map((a) => String(a).trim().toLowerCase())
//     : [];

//   if (validAnswers.includes(normalizedInput)) {
//     state.activePuzzleDate = null;
//     await saveState(state);

//     await ctx.reply(
//       `✅ ${escapeHtml(puzzle.reward || "Точно в цель! Слово угадано.")}`,
//       { parse_mode: "HTML" },
//     );
//   } else {
//     const hintText = puzzle.hint
//       ? `Мимо! Подсказка: ${escapeHtml(puzzle.hint)}`
//       : "Пока не то слово — попробуй ещё раз!";
//     await ctx.reply(`🤔 ${hintText}`, { parse_mode: "HTML" });
//   }
// });
// async function runDailyDigest() {
//   const state = await loadState();
//   const chatId = state.userChatId || process.env.TARGET_CHAT_ID;
//   if (!chatId) return;

//   const today = getTodayKey();
//   if (today === "2027-01-01") return;
//   if (state.lastSentDate === today) return;

//   const sent = await sendDayEntry(chatId, today);
//   if (sent) {
//     state.lastSentDate = today;
//     await saveState(state);
//   }
// }

// cron.schedule(
//   "0 9 * * *", // Ежедневная рассылка в 09:00 по местному времени
//   async () => {
//     await runDailyDigest();
//   },
//   { timezone: TIMEZONE },
// );

// // Обработчики новогоднего мини-квеста
// bot.action("intro:step1", async (ctx) => {
//   const data = await loadData();
//   const step1 = data.introQuest?.step1;
//   await ctx.answerCbQuery();
//   if (!step1) return;

//   const rows = [];
//   if (Array.isArray(step1.choices) && step1.choices.length > 0) {
//     const btns = step1.choices.map((c, i) =>
//       Markup.button.callback(
//         c.label || `Вариант ${i + 1}`,
//         `intro:choice:${i}`,
//       ),
//     );
//     for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
//   }
//   rows.push([
//     Markup.button.callback(step1.nextButtonText || "Далее", "intro:step2"),
//   ]);

//   await ctx.reply(step1.text, {
//     parse_mode: "HTML",
//     ...Markup.inlineKeyboard(rows),
//   });
// });
// const RPS_MOVES = {
//   rock: { label: "🪨 Камень", beats: "scissors" },
//   scissors: { label: "✂️ Ножницы", beats: "paper" },
//   paper: { label: "📄 Бумага", beats: "rock" },
// };

// function buildRpsKeyboard() {
//   return Markup.inlineKeyboard([
//     [
//       Markup.button.callback("🪨 Камень", "rps:rock"),
//       Markup.button.callback("✂️ Ножницы", "rps:scissors"),
//       Markup.button.callback("📄 Бумага", "rps:paper"),
//     ],
//   ]);
// }

// bot.action("intro:rps", async (ctx) => {
//   const data = await loadData();
//   const rps = data.introQuest?.rps;
//   await ctx.answerCbQuery();
//   if (!rps) return;

//   const state = await loadState();
//   state.introStep = "rps";
//   state.rpsWins = 0;
//   await saveState(state);

//   await ctx.reply(rps.text || "Сыграем в камень, ножницы, бумагу?", {
//     parse_mode: "HTML",
//     ...buildRpsKeyboard(),
//   });
// });

// bot.action(/^rps:(rock|scissors|paper)$/, async (ctx) => {
//   const playerMove = ctx.match[1];
//   const data = await loadData();
//   const rps = data.introQuest?.rps;
//   await ctx.answerCbQuery();
//   if (!rps) return;

//   const state = await loadState();
//   const winsNeeded = rps.winsNeeded || 2;
//   let wins = Number(state.rpsWins || 0);

//   const keys = Object.keys(RPS_MOVES);
//   const botMove = keys[Math.floor(Math.random() * keys.length)];

//   let outcomeLine = "";
//   if (playerMove === botMove) {
//     outcomeLine = `🤝 <b>Ничья!</b> Оба выбрали ${
//       RPS_MOVES[playerMove].label
//     }. ${escapeHtml(rps.drawComment || "")}`;
//   } else if (RPS_MOVES[playerMove].beats === botMove) {
//     wins += 1;
//     outcomeLine = `✅ <b>Твой ход выиграл!</b> Ты: ${
//       RPS_MOVES[playerMove].label
//     }, Лаки: ${RPS_MOVES[botMove].label}.\n${escapeHtml(rps.winComment || "")}`;
//   } else {
//     outcomeLine = `❌ <b>Раунд за Лаки!</b> Ты: ${
//       RPS_MOVES[playerMove].label
//     }, Лаки: ${RPS_MOVES[botMove].label}.\n${escapeHtml(
//       rps.loseComment || "",
//     )}`;
//   }

//   if (wins >= winsNeeded) {
//     state.introStep = null;
//     state.rpsWins = 0;
//     await saveState(state);

//     const targetDate = rps.targetDate || "2027-01-01";
//     await ctx.reply(
//       `${outcomeLine}\n\n${rps.successText || "Допуск получен!"}`,
//       {
//         parse_mode: "HTML",
//         ...Markup.inlineKeyboard([
//           Markup.button.callback(
//             rps.unlockButtonText || "Открыть первый день",
//             `open:${targetDate}`,
//           ),
//         ]),
//       },
//     );
//   } else {
//     state.rpsWins = wins;
//     await saveState(state);

//     await ctx.reply(
//       `${outcomeLine}\n\nПобед: <b>${wins} / ${winsNeeded}</b>. Следующий ход:`,
//       {
//         parse_mode: "HTML",
//         ...buildRpsKeyboard(),
//       },
//     );
//   }
// });
// bot.action(/^intro:choice:(\d+)$/, async (ctx) => {
//   const idx = Number(ctx.match[1]);
//   const data = await loadData();
//   const choice = data.introQuest?.step1?.choices?.[idx];
//   await ctx.answerCbQuery();
//   if (!choice) return;

//   await ctx.reply(`🐾 ${escapeHtml(choice.reply || "Принято!")}`, {
//     parse_mode: "HTML",
//   });
// });

// bot.action("intro:step2", async (ctx) => {
//   const data = await loadData();
//   const step2 = data.introQuest?.step2;
//   await ctx.answerCbQuery();
//   if (!step2) return;

//   const state = await loadState();
//   state.introStep = "step2";
//   await saveState(state);

//   await ctx.reply(step2.text, { parse_mode: "HTML" });
// });
// bot.launch();
// console.log("NY Calendar bot running...");

// process.once("SIGINT", () => bot.stop("SIGINT"));
// process.once("SIGTERM", () => bot.stop("SIGTERM"));
