import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type AgentPostPlugin from "./main";
import { setUiLocalePreference, t } from "./i18n";
import { DeviceRole, LocalePreference, ProviderId } from "./types";

export class AgentPostSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: AgentPostPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: t("settings.title") });
    containerEl.createEl("p", {
      text: t("settings.subtitle"),
      cls: "setting-item-description",
    });

    new Setting(containerEl)
      .setName(t("settings.langName"))
      .setDesc(t("settings.langDesc"))
      .addDropdown((d) =>
        d
          .addOption("auto", t("settings.langAuto"))
          .addOption("zh", "简体中文")
          .addOption("en", "English")
          .setValue(this.plugin.settings.uiLanguage || "auto")
          .onChange(async (val) => {
            this.plugin.settings.uiLanguage = val as LocalePreference;
            setUiLocalePreference(this.plugin.settings.uiLanguage);
            await this.plugin.saveSettings();
            this.plugin.refreshStatusBar();
            this.display();
          })
      );

    const isMobile = this.plugin.isMobileClient;

    if (isMobile) {
      const mobileBanner = containerEl.createDiv({ cls: "ap-mobile-banner" });
      mobileBanner.createDiv({
        text: t("settings.mobileBannerTitle"),
        cls: "ap-mobile-banner-title",
      });
      mobileBanner.createDiv({
        text: t("settings.mobileBannerDesc"),
        cls: "ap-mobile-banner-desc",
      });
    } else {
      // Runtime diagnostics block (Desktop only)
      const diagBox = containerEl.createDiv({ cls: "ap-diag-box" });
      diagBox.createEl("div", {
        text: t("settings.diagIntro"),
        cls: "ap-diag-text",
      });

      new Setting(containerEl)
        .setName(t("settings.diagName"))
        .setDesc(t("settings.diagDesc"))
        .addButton((btn) =>
          btn
            .setButtonText(t("settings.diagBtn"))
            .setCta()
            .onClick(async () => {
              btn.setDisabled(true);
              btn.setButtonText(t("settings.diagRunning"));
              diagBox.empty();
              try {
                const results = await this.plugin.detectRuntimes();
                for (const r of results) {
                  const row = diagBox.createDiv({ cls: "ap-diag-row" });
                  const icon = r.available ? "✅" : "❌";
                  row.setText(
                    `${icon} ${r.provider.toUpperCase()}: ${
                      r.available
                        ? `${r.version || "OK"} (${r.executablePath})${r.authHint ? " · " + r.authHint : ""}`
                        : r.error || "Not found"
                    }`
                  );
                }
              } finally {
                btn.setDisabled(false);
                btn.setButtonText(t("settings.diagBtn"));
              }
            })
        );
    }

    containerEl.createEl("h3", { text: t("settings.sectionDevice") });

    if (!isMobile) {
      new Setting(containerEl)
        .setName("本机设备角色")
        .setDesc(
          `当前设备 ID：${this.plugin.deviceConfig.hostId}。备用电脑选「仅客户端模式」可保留全部快捷键、右键引用与侧栏状态，但绝不抢单执行。`
        )
        .addDropdown((d) =>
          d
            .addOption("runner", "执行机 (Runner · 执行归属本机的会话)")
            .addOption("client", "仅客户端 (Client-only · 交由其他执行机同步执行)")
            .setValue(this.plugin.deviceConfig.role)
            .onChange(async (val) => {
              this.plugin.deviceConfig.role = val as DeviceRole;
              await this.plugin.saveDeviceConfig();
              this.plugin.refreshStatusBar();
              this.display();
            })
        );

      new Setting(containerEl)
        .setName("本机显示名称 (host)")
        .setDesc("写入新建/绑定会话的 frontmatter，便于多台 PC 区分会话归属")
        .addText((t) =>
          t
            .setPlaceholder("My-MacBook-Pro")
            .setValue(this.plugin.deviceConfig.hostName)
            .onChange(async (val) => {
              const clean = val.trim();
              if (!clean) return;
              this.plugin.deviceConfig.hostName = clean;
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    const knownHostList = Object.values(this.plugin.settings.knownHosts ?? {});
    if (knownHostList.length > 0) {
      new Setting(containerEl)
        .setName("Vault 默认主执行机 (default_host)")
        .setDesc(
          "当手机端或外部笔记发起未指定 host 的新会话请求（如 @codex / @agy）时，仅由该主机接单，避免多机并发抢跑"
        )
        .addDropdown((d) => {
          for (const h of knownHostList) {
            d.addOption(h.hostId, `${h.hostName} (${h.platform} · ${h.hostId})`);
          }
          if (this.plugin.settings.defaultHostId) {
            d.setValue(this.plugin.settings.defaultHostId);
          }
          d.onChange(async (val) => {
            this.plugin.settings.defaultHostId = val;
            await this.plugin.saveSettings();
          });
        });
    }

    containerEl.createEl("h3", { text: "全局开关与目录结构" });

    new Setting(containerEl)
      .setName("暂停全部自动派发（全局总闸）")
      .setDesc("开启后暂停所有复选框触发、隐藏批注与外部会话同步")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.paused).onChange(async (val) => {
          this.plugin.settings.paused = val;
          await this.plugin.saveSettings();
          this.plugin.refreshStatusBar();
        })
      );

    new Setting(containerEl)
      .setName("文件树自动置顶 Agent Post 文件夹")
      .setDesc("将 Agent Post 根目录固定在左侧文件列表最上方（不修改文件排序，随时可关闭）")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.pinRootFolderTop).onChange(async (val) => {
          this.plugin.settings.pinRootFolderTop = val;
          await this.plugin.saveSettings();
          this.plugin.refreshStatusBar();
        })
      );

    new Setting(containerEl)
      .setName("Threads 会话目录")
      .setDesc("每个命名 Agent 的 Append-Only 主档案所在目录")
      .addText((t) =>
        t
          .setPlaceholder("Agent Post/Threads")
          .setValue(this.plugin.settings.threadsFolder)
          .onChange(async (val) => {
            this.plugin.settings.threadsFolder = val.trim() || "Agent Post/Threads";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Rooms 共享讨论室目录")
      .setDesc("多 Agent 群聊共享文档目录")
      .addText((t) =>
        t
          .setPlaceholder("Agent Post/Rooms")
          .setValue(this.plugin.settings.roomsFolder)
          .onChange(async (val) => {
            this.plugin.settings.roomsFolder = val.trim() || "Agent Post/Rooms";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Artifacts 产物归档目录")
      .setDesc("引导 Agent 将报告/图表/PDF/表格等交付物保存到 <目录>/<Handle>/，方便在 Obsidian 直接打开")
      .addText((t) =>
        t
          .setPlaceholder("Agent Post/Artifacts")
          .setValue(this.plugin.settings.artifactsFolder)
          .onChange(async (val) => {
            this.plugin.settings.artifactsFolder =
              val.trim() || "Agent Post/Artifacts";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("收件箱笔记路径 (Agent Inbox)")
      .setDesc("统一纯文本通知收件箱，勾选复选框可跨端标已读")
      .addText((t) =>
        t
          .setPlaceholder("Agent Post/Agent Inbox.md")
          .setValue(this.plugin.settings.inboxPath)
          .onChange(async (val) => {
            this.plugin.settings.inboxPath = val.trim() || "Agent Post/Agent Inbox.md";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("通讯录 Bases 文件路径")
      .setDesc("Obsidian 原生 .base 数据库总览视图路径")
      .addText((t) =>
        t
          .setPlaceholder("Agent Post/Agent Hub.base")
          .setValue(this.plugin.settings.basePath)
          .onChange(async (val) => {
            this.plugin.settings.basePath = val.trim() || "Agent Post/Agent Hub.base";
            await this.plugin.saveSettings();
          })
      )
      .addButton((b) =>
        b.setButtonText("生成/重置 Hub").onClick(async () => {
          await this.plugin.ensureWorkspaceFiles(true);
          new Notice("已更新 Agent Hub.base 与 Agent Inbox.md");
        })
      );

    containerEl.createEl("h3", { text: t("settings.sectionProviders") });

    new Setting(containerEl)
      .setName(t("settings.defaultProvider"))
      .setDesc(t("settings.defaultProviderDesc"))
      .addDropdown((d) =>
        d
          .addOption("codex", "Codex")
          .addOption("agy", "Antigravity (agy)")
          .addOption("claude", "Claude Code (claude)")
          .addOption("workbuddy", "WorkBuddy / CodeBuddy")
          .setValue(this.plugin.settings.defaultProvider)
          .onChange(async (val) => {
            this.plugin.settings.defaultProvider = val as ProviderId;
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName("Codex CLI 路径（仅存本机，留空自动探测）")
        .setDesc("自动兼容 macOS NVM / Homebrew / ChatGPT.app 内置路径，不会覆盖其他电脑的路径")
        .addText((t) =>
          t
            .setPlaceholder("自动探测")
            .setValue(this.plugin.deviceConfig.codexPath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.codexPath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName("Codex 默认模型（留空使用 CLI 默认）")
      .addText((t) =>
        t
          .setPlaceholder("留空使用默认配置")
          .setValue(this.plugin.settings.codexModel)
          .onChange(async (val) => {
            this.plugin.settings.codexModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName("Antigravity (agy) CLI 路径（仅存本机，留空自动探测）")
        .setDesc("默认探测 ~/.local/bin/agy 与 PATH，仅存本机不跨设备覆盖")
        .addText((t) =>
          t
            .setPlaceholder("自动探测")
            .setValue(this.plugin.deviceConfig.agyPath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.agyPath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName("Antigravity 默认模型（留空使用 CLI 默认）")
      .setDesc("例如 gemini-4-neon-high、gemini-4-hydrogen-low（运行 agy models 查看）")
      .addText((t) =>
        t
          .setPlaceholder("留空使用默认配置")
          .setValue(this.plugin.settings.agyModel)
          .onChange(async (val) => {
            this.plugin.settings.agyModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName("Claude Code (claude) CLI 路径（仅存本机，留空自动探测）")
        .setDesc("默认探测 ~/.local/bin/claude 与 PATH，支持原生 stream-json 与 --resume")
        .addText((t) =>
          t
            .setPlaceholder("自动探测")
            .setValue(this.plugin.deviceConfig.claudePath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.claudePath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName("Claude Code 默认模型（留空使用 CLI 默认）")
      .setDesc("例如 sonnet、opus 或自定义网关模型 ID")
      .addText((t) =>
        t
          .setPlaceholder("留空使用默认配置")
          .setValue(this.plugin.settings.claudeModel)
          .onChange(async (val) => {
            this.plugin.settings.claudeModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName("WorkBuddy / CodeBuddy CLI 路径（仅存本机，留空自动探测）")
        .setDesc("自动探测 PATH 上的 codebuddy/cbc 或 WorkBuddy.app 内置 CLI（附带内置 Node 22）")
        .addText((t) =>
          t
            .setPlaceholder("自动探测")
            .setValue(this.plugin.deviceConfig.workbuddyPath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.workbuddyPath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName("WorkBuddy 默认模型（留空使用 CLI 默认）")
      .setDesc("例如 auto、glm-5.1、kimi-k2.5 或 ~/.workbuddy/models.json 中的自定义模型 ID")
      .addText((t) =>
        t
          .setPlaceholder("留空使用默认配置")
          .setValue(this.plugin.settings.workbuddyModel)
          .onChange(async (val) => {
            this.plugin.settings.workbuddyModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("h3", { text: "上下文装袋与同步" });

    new Setting(containerEl)
      .setName("自动装袋追问中的 [[双链]] 笔记")
      .setDesc("发送时自动读取你在追问里引用的 [[笔记]] 或 [[笔记#小节]] 作为上下文")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoHydrateWikilinks).onChange(async (val) => {
          this.plugin.settings.autoHydrateWikilinks = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("支持隐藏批注触发 (%% @handle ... %%)")
      .setDesc("在普通笔记中写入 Obsidian 隐藏批注并保存后自动触发（受防抖与幂等账本保护）")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.autoTriggerHiddenComments)
          .onChange(async (val) => {
            this.plugin.settings.autoTriggerHiddenComments = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("外部会话增量同步间隔（秒）")
      .setDesc("定时从已绑定的外部 Codex / AGY 会话拉取新消息追加到文档（0 表示关闭自动轮询）")
      .addText((t) =>
        t
          .setValue(String(this.plugin.settings.externalSyncIntervalSec))
          .onChange(async (val) => {
            const n = Number(val);
            if (!Number.isNaN(n) && n >= 0) {
              this.plugin.settings.externalSyncIntervalSec = Math.floor(n);
              await this.plugin.saveSettings();
              this.plugin.restartSyncTimer();
            }
          })
      );
  }
}
