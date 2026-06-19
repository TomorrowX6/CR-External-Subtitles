const DEFAULTS = {
  assrtEnabled: true,
  assrtToken: "",
  assrtBaseUrl: "https://api.assrt.net/v1",
  assrtMirrorBaseUrl: "https://api.makedie.me/v1",
  opensubtitlesEnabled: true,
  opensubtitlesApiKey: "",
  opensubtitlesBaseUrl: "https://api.opensubtitles.com/api/v1",
  opensubtitlesJwt: "",
  opensubtitlesUserAgent: "CR External Subtitles v0.2.0",
  opensubtitlesLanguages: "en,zh-CN,zh-TW",
  opensubtitlesSubFormat: "srt",
  subtitleSourcePriority: "opensubtitles,assrt",
  aiBaseUrl: "",
  aiApiKey: "",
  aiModel: "deepseek-v4-pro",
  aiEnabled: true,
  autoDisableNativeCaptions: true,
  autoLoadBestMatch: true
};

const ids = Object.keys(DEFAULTS);

document.addEventListener("DOMContentLoaded", async () => {
  await load();
  document.getElementById("save").addEventListener("click", save);
  document.getElementById("reset").addEventListener("click", async () => {
    await send("settings:update", DEFAULTS);
    await load();
    flash("saveStatus", "已恢复默认设置");
  });
  document.getElementById("quota").addEventListener("click", testQuota);
  document.getElementById("opensubtitlesTest").addEventListener("click", testOpenSubtitles);
});

async function load() {
  const settings = await send("settings:get");
  for (const id of ids) {
    const element = document.getElementById(id);
    if (!element) continue;
    if (element.type === "checkbox") {
      element.checked = Boolean(settings[id]);
    } else {
      element.value = settings[id] ?? "";
    }
  }
}

async function save() {
  const patch = {};
  for (const id of ids) {
    const element = document.getElementById(id);
    if (!element) continue;
    patch[id] = element.type === "checkbox" ? element.checked : element.value.trim();
  }
  await send("settings:update", patch);
  flash("saveStatus", "已保存");
}

async function testQuota() {
  const status = document.getElementById("quotaStatus");
  status.textContent = "测试中";
  try {
    await save();
    const result = await send("assrt:quota");
    status.textContent = `剩余配额：${result?.user?.quota ?? "未知"}`;
  } catch (error) {
    status.textContent = `失败：${error.message}`;
  }
}

async function testOpenSubtitles() {
  const status = document.getElementById("opensubtitlesStatus");
  status.textContent = "测试中";
  try {
    await save();
    const result = await send("opensubtitles:formats");
    const formats = result?.data?.output_formats || [];
    status.textContent = formats.length ? `可用格式：${formats.slice(0, 5).join(", ")}` : "连接成功";
  } catch (error) {
    status.textContent = `失败：${error.message}`;
  }
}

function flash(id, message) {
  const element = document.getElementById(id);
  element.textContent = message;
  clearTimeout(element._timer);
  element._timer = setTimeout(() => {
    element.textContent = "";
  }, 2500);
}

function send(type, payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || "Extension request failed"));
        return;
      }
      resolve(response.result);
    });
  });
}
