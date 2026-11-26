const GITHUB_API = "https://api.github.com/search/repositories";
const TRANSLATE_APIS = {
  google: "https://translate.googleapis.com/translate_a/single",
  myMemory: "https://api.mymemory.translated.net/get"
};
const $ = (selector) => document.querySelector(selector);

const grid = $("#project-grid");
const statusBox = $("#status");
const countBox = $("#result-count");
const loadMoreButton = $("#load-more");

let currentQuery = "stars:>5000";
let page = 1;
let loading = false;
let translationQueue = [];
let activeTranslations = 0;
const translationCache = new Map();

function escapeHTML(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}
function compactNumber(value = 0) {
  return new Intl.NumberFormat("ru-RU", {
    notation: value >= 1000 ? "compact" : "standard",
    maximumFractionDigits: 1
  }).format(value);
}
function buildSearchQuery() {
  const phrase = $("#search-input").value.trim();
  const language = $("#language-filter").value;
  const starsMin = $("#stars-min-filter").value.trim();
  const starsMax = $("#stars-max-filter").value.trim();
  const forksMin = $("#forks-filter").value.trim();
  const topic = $("#topic-filter").value.trim().toLowerCase().replace(/\s+/g, "-");
  const license = $("#license-filter").value;
  const updatedDays = $("#updated-filter").value;
  const includeArchived = $("#archived-filter").checked;

  const qualifiers = [];
  if (language) qualifiers.push(`language:${language}`);
  if (starsMin && Number(starsMin) >= 0) qualifiers.push(`stars:>=${Math.floor(Number(starsMin))}`);
  if (starsMax && Number(starsMax) >= 0) qualifiers.push(`stars:<=${Math.floor(Number(starsMax))}`);
  if (forksMin && Number(forksMin) >= 0) qualifiers.push(`forks:>=${Math.floor(Number(forksMin))}`);
  if (topic) qualifiers.push(`topic:${topic}`);
  if (license) qualifiers.push(`license:${license}`);
  if (updatedDays) {
    const date = new Date();
    date.setDate(date.getDate() - Number(updatedDays));
    qualifiers.push(`pushed:>=${date.toISOString().slice(0, 10)}`);
  }
  if (!includeArchived) qualifiers.push("archived:false");
  return [phrase, ...qualifiers, "stars:>10"].filter(Boolean).join(" ");
}

function updateActiveFilters() {
  const labels = [];
  const language = $("#language-filter").value;
  const starsMin = $("#stars-min-filter").value;
  const starsMax = $("#stars-max-filter").value;
  const forksMin = $("#forks-filter").value;
  const topic = $("#topic-filter").value.trim();
  const license = $("#license-filter").selectedOptions[0]?.textContent;
  const updated = $("#updated-filter").selectedOptions[0]?.textContent;
  if (language) labels.push(`Язык: ${language}`);
  if (starsMin) labels.push(`Звёзды от: ${starsMin}`);
  if (starsMax) labels.push(`Звёзды до: ${starsMax}`);
  if (forksMin) labels.push(`Форки от: ${forksMin}`);
  if (topic) labels.push(`Тема: ${topic}`);
  if ($("#license-filter").value) labels.push(`Лицензия: ${license}`);
  if ($("#updated-filter").value) labels.push(updated);
  if ($("#archived-filter").checked) labels.push("Включая архивные");
  const container = $("#active-filters");
  container.innerHTML = labels.length
    ? `<span class="active-filters-label">Активно:</span>${labels.map(label => `<span class="filter-chip">${escapeHTML(label)}</span>`).join("")}`
    : '<span class="active-filters-empty">Дополнительные фильтры не выбраны</span>';
}
function setStatus(message, isError = false) {
  statusBox.textContent = message;
  statusBox.classList.toggle("error", isError);
}
function translationKey(text) {
  return text.trim().toLowerCase();
}
function getCachedTranslation(text) {
  const key = translationKey(text);
  if (translationCache.has(key)) return translationCache.get(key);
  try {
    const saved = JSON.parse(localStorage.getItem("gh-ru-translations") || "{}");
    if (saved[key]) {
      translationCache.set(key, saved[key]);
      return saved[key];
    }
  } catch (_) {}
  return null;
}
function saveTranslation(original, translated) {
  const key = translationKey(original);
  translationCache.set(key, translated);
  try {
    const saved = JSON.parse(localStorage.getItem("gh-ru-translations") || "{}");
    saved[key] = translated;
    const entries = Object.entries(saved).slice(-250);
    localStorage.setItem("gh-ru-translations", JSON.stringify(Object.fromEntries(entries)));
  } catch (_) {}
}
function looksRussian(text) {
  const letters = String(text).match(/[A-Za-zА-Яа-яЁё]/g) || [];
  const russian = String(text).match(/[А-Яа-яЁё]/g) || [];
  return letters.length > 0 && russian.length / letters.length > 0.18;
}

async function fetchJSON(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      mode: "cors",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function translateWithGoogle(text) {
  const params = new URLSearchParams({
    client: "gtx",
    sl: "auto",
    tl: "ru",
    dt: "t",
    q: text
  });
  const data = await fetchJSON(`${TRANSLATE_APIS.google}?${params}`);
  const translated = Array.isArray(data?.[0])
    ? data[0].map(part => part?.[0] || "").join("").trim()
    : "";
  if (!translated) throw new Error("Google Translate вернул пустой ответ");
  return translated;
}

async function translateWithMyMemory(text) {
  const params = new URLSearchParams({ q: text, langpair: "autodetect|ru" });
  const data = await fetchJSON(`${TRANSLATE_APIS.myMemory}?${params}`);
  const translated = data?.responseData?.translatedText;
  if (!translated || Number(data.responseStatus) !== 200) {
    throw new Error(data?.responseDetails || "MyMemory не вернул перевод");
  }
  return translated
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

async function translateDescription(text) {
  if (!text) return { text, translated: false };
  if (looksRussian(text)) return { text, translated: false };

  const cached = getCachedTranslation(text);
  if (cached) return { text: cached, translated: true, cached: true };

  // Описание репозитория обычно короткое, но длинный текст делим на части.
  const chunks = text.match(/[\s\S]{1,450}/g) || [text];
  const translatedChunks = [];
  let lastError;

  for (const chunk of chunks) {
    let translated = "";
    try {
      translated = await translateWithGoogle(chunk);
    } catch (googleError) {
      lastError = googleError;
      try {
        translated = await translateWithMyMemory(chunk);
      } catch (myMemoryError) {
        lastError = myMemoryError;
        throw new Error(`Не удалось подключиться к сервисам перевода: ${lastError.message}`);
      }
    }
    translatedChunks.push(translated);
  }

  const result = translatedChunks.join(" ").trim();
  if (!result) throw new Error("Сервисы перевода вернули пустой результат");
  saveTranslation(text, result);
  return { text: result, translated: true };
}
function queueTranslation(original, descriptionElement, stateElement) {
  if (!original || looksRussian(original)) {
    stateElement.textContent = "";
    return;
  }
  const cached = getCachedTranslation(original);
  if (cached) {
    descriptionElement.textContent = cached;
    stateElement.textContent = "Переведено на русский";
    return;
  }
  stateElement.textContent = "Переводим описание…";
  translationQueue.push(async () => {
    try {
      const result = await translateDescription(original);
      descriptionElement.textContent = result.text || original;
      stateElement.textContent = result.translated ? "Переведено на русский" : "";
    } catch (error) {
      descriptionElement.textContent = original;
      stateElement.textContent = "Перевод недоступен · показан оригинал";
      stateElement.title = error.message || "Проверьте подключение к сервису перевода";
    }
  });
  runTranslationQueue();
}
function runTranslationQueue() {
  while (activeTranslations < 2 && translationQueue.length) {
    const task = translationQueue.shift();
    activeTranslations++;
    task().finally(() => {
      activeTranslations--;
      runTranslationQueue();
    });
  }
}
function renderRepositories(repositories, append) {
  if (!append) grid.innerHTML = "";
  if (!repositories.length && !append) {
    setStatus("По вашему запросу ничего не найдено. Попробуйте изменить поисковую фразу.");
    return;
  }
  for (const repo of repositories) {
    const card = document.createElement("article");
    card.className = "project-card";
    const originalDescription = repo.description || "У этого репозитория пока нет описания.";
    const topicMarkup = (repo.topics || []).slice(0, 3)
      .map(topic => `<span class="topic">${escapeHTML(topic)}</span>`).join("");

    card.innerHTML = `
      <div class="card-heading">
        <img class="avatar" src="${escapeHTML(repo.owner.avatar_url)}" alt="" loading="lazy">
        <div><div class="repo-name">${escapeHTML(repo.name)}</div><div class="owner">${escapeHTML(repo.owner.login)}</div></div>
      </div>
      <p class="description"></p>
      <div class="translation-state"></div>
      <div class="topics">${topicMarkup}</div>
      <div class="card-meta">
        ${repo.language ? `<span>${escapeHTML(repo.language)}</span>` : ""}
        <span>★ ${compactNumber(repo.stargazers_count)}</span>
        <span>⑂ ${compactNumber(repo.forks_count)}</span>
        <a href="${escapeHTML(repo.html_url)}" target="_blank" rel="noopener noreferrer">Открыть GitHub ↗</a>
      </div>`;

    grid.appendChild(card);
    queueTranslation(
      originalDescription,
      card.querySelector(".description"),
      card.querySelector(".translation-state")
    );
  }
}
async function loadProjects({ reset = false } = {}) {
  if (loading) return;
  if (reset) {
    page = 1;
    grid.innerHTML = "";
    translationQueue = [];
  }
  loading = true;
  setStatus("Загружаем проекты GitHub…");
  loadMoreButton.hidden = true;
  const sort = $("#sort-filter").value;
  const params = new URLSearchParams({
    q: currentQuery,
    sort: ["updated", "forks", "help-wanted-issues"].includes(sort) ? sort : "stars",
    order: $("#order-filter").value || "desc",
    per_page: "18",
    page: String(page)
  });
  try {
    const response = await fetch(`${GITHUB_API}?${params}`, {
      headers: { Accept: "application/vnd.github+json" }
    });
    if (response.status === 403 || response.status === 429) {
      throw new Error("GitHub временно ограничил количество запросов. Попробуйте позже.");
    }
    if (!response.ok) throw new Error(`GitHub API вернул ошибку ${response.status}.`);

    const data = await response.json();
    setStatus("");
    countBox.textContent = `Найдено: ${compactNumber(data.total_count || 0)}`;
    renderRepositories(data.items || [], !reset && page > 1);
    loadMoreButton.hidden = !data.items?.length || page * 18 >= Math.min(data.total_count || 0, 1000);
  } catch (error) {
    setStatus(`${error.message} Проверьте подключение к интернету.`, true);
    countBox.textContent = "Не удалось загрузить";
  } finally {
    loading = false;
  }
}
function applyFilters() {
  const minStars = Number($("#stars-min-filter").value);
  const maxStars = Number($("#stars-max-filter").value);
  if ($("#stars-min-filter").value && $("#stars-max-filter").value && minStars > maxStars) {
    setStatus("Минимум звёзд не может быть больше максимума.", true);
    return;
  }
  currentQuery = buildSearchQuery() || "stars:>5000";
  updateActiveFilters();
  loadProjects({ reset: true });
}

$("#search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  applyFilters();
});

document.querySelectorAll(".advanced-filter").forEach((control) => {
  control.addEventListener("change", applyFilters);
  if (control.matches('input[type="text"], input[type="number"]')) {
    control.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        applyFilters();
      }
    });
  }
});
loadMoreButton.addEventListener("click", () => {
  page += 1;
  loadProjects();
});
$("#reset-button").addEventListener("click", () => {
  $("#search-input").value = "";
  $("#language-filter").value = "";
  $("#stars-min-filter").value = "";
  $("#stars-max-filter").value = "";
  $("#forks-filter").value = "";
  $("#topic-filter").value = "";
  $("#license-filter").value = "";
  $("#updated-filter").value = "";
  $("#sort-filter").value = "stars";
  $("#order-filter").value = "desc";
  $("#archived-filter").checked = false;
  currentQuery = "stars:>5000";
  updateActiveFilters();
  loadProjects({ reset: true });
});

document.querySelectorAll("[data-query]").forEach((button) => {
  button.addEventListener("click", () => {
    $("#search-input").value = button.dataset.query;
    currentQuery = buildSearchQuery();
    loadProjects({ reset: true });
  });
});
loadProjects({ reset: true });
updateActiveFilters();
