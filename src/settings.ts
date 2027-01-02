import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type AgentPostPlugin from "./main";
import { setUiLocalePreference, t } from "./i18n";
import { ALL_PROVIDER_IDS, PROVIDER_CATALOG } from "./protocol/providers";
import { DeviceRole, LocalePreference, ProviderId } from "./types";

export class AgentPostSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: AgentPostPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName(t("settings.title"))
      .setDesc(t("settings.subtitle"))
      .setHeading();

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
      diagBox.createDiv({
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

    new Setting(containerEl).setName(t("settings.sectionDevice")).setHeading();

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.deviceRoleName"))
        .setDesc(
          t("settings.deviceRoleDesc", {
            hostId: this.plugin.deviceConfig.hostId,
          })
        )
        .addDropdown((d) =>
          d
            .addOption("runner", t("settings.roleRunner"))
            .addOption("client", t("settings.roleClient"))
            .setValue(this.plugin.deviceConfig.role)
            .onChange(async (val) => {
              this.plugin.deviceConfig.role = val as DeviceRole;
              await this.plugin.saveDeviceConfig();
              this.plugin.refreshStatusBar();
              this.display();
            })
        );

      new Setting(containerEl)
        .setName(t("settings.hostName"))
        .setDesc(t("settings.hostNameDesc"))
        .addText((input) =>
          input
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
        .setName(t("settings.defaultHostName"))
        .setDesc(t("settings.defaultHostDesc"))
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

    new Setting(containerEl).setName(t("settings.sectionWorkspace")).setHeading();

    new Setting(containerEl)
      .setName(t("settings.pauseName"))
      .setDesc(t("settings.pauseDesc"))
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.paused).onChange(async (val) => {
          this.plugin.settings.paused = val;
          await this.plugin.saveSettings();
          this.plugin.refreshStatusBar();
        })
      );

    new Setting(containerEl)
      .setName(t("settings.pinRootName"))
      .setDesc(t("settings.pinRootDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.pinRootFolderTop)
          .onChange(async (val) => {
            this.plugin.settings.pinRootFolderTop = val;
            await this.plugin.saveSettings();
            this.plugin.refreshStatusBar();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.autoCollapseName"))
      .setDesc(t("settings.autoCollapseDesc"))
      .addText((input) =>
        input
          .setPlaceholder("6")
          .setValue(String(this.plugin.settings.autoCollapseKeepTurns ?? 6))
          .onChange(async (val) => {
            const n = Number(val);
            if (!Number.isNaN(n) && n >= 0) {
              this.plugin.settings.autoCollapseKeepTurns = Math.floor(n);
              await this.plugin.saveSettings();
              this.plugin.refreshTurnFoldWidgets();
            }
          })
      );

    new Setting(containerEl)
      .setName(t("settings.threadsFolderName"))
      .setDesc(t("settings.threadsFolderDesc"))
      .addText((input) =>
        input
          .setPlaceholder("Agent Post/Threads")
          .setValue(this.plugin.settings.threadsFolder)
          .onChange(async (val) => {
            this.plugin.settings.threadsFolder =
              val.trim() || "Agent Post/Threads";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.roomsFolderName"))
      .setDesc(t("settings.roomsFolderDesc"))
      .addText((input) =>
        input
          .setPlaceholder("Agent Post/Rooms")
          .setValue(this.plugin.settings.roomsFolder)
          .onChange(async (val) => {
            this.plugin.settings.roomsFolder = val.trim() || "Agent Post/Rooms";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.artifactsFolderName"))
      .setDesc(t("settings.artifactsFolderDesc"))
      .addText((input) =>
        input
          .setPlaceholder("Agent Post/Artifacts")
          .setValue(this.plugin.settings.artifactsFolder)
          .onChange(async (val) => {
            this.plugin.settings.artifactsFolder =
              val.trim() || "Agent Post/Artifacts";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.inboxPathName"))
      .setDesc(t("settings.inboxPathDesc"))
      .addText((input) =>
        input
          .setPlaceholder("Agent Post/Agent Inbox.md")
          .setValue(this.plugin.settings.inboxPath)
          .onChange(async (val) => {
            this.plugin.settings.inboxPath =
              val.trim() || "Agent Post/Agent Inbox.md";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.basePathName"))
      .setDesc(t("settings.basePathDesc"))
      .addText((input) =>
        input
          .setPlaceholder("Agent Post/Agent Hub.base")
          .setValue(this.plugin.settings.basePath)
          .onChange(async (val) => {
            this.plugin.settings.basePath =
              val.trim() || "Agent Post/Agent Hub.base";
            await this.plugin.saveSettings();
          })
      )
      .addButton((b) =>
        b.setButtonText(t("settings.resetHubBtn")).onClick(async () => {
          await this.plugin.ensureWorkspaceFiles(true);
          new Notice(t("notice.hubUpdated"));
        })
      );

    new Setting(containerEl).setName(t("settings.sectionProviders")).setHeading();

    new Setting(containerEl)
      .setName(t("settings.defaultProvider"))
      .setDesc(t("settings.defaultProviderDesc"))
      .addDropdown((d) => {
        for (const pid of ALL_PROVIDER_IDS) {
          d.addOption(pid, PROVIDER_CATALOG[pid].dropdownLabel);
        }
        return d.setValue(this.plugin.settings.defaultProvider).onChange(async (val) => {
          this.plugin.settings.defaultProvider = val as ProviderId;
          await this.plugin.saveSettings();
        });
      });

    const cliPlaceholder = t("settings.cliPathAutoPlaceholder");
    const modelPlaceholder = t("settings.modelDefaultPlaceholder");

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.codexPathName"))
        .setDesc(t("settings.codexPathDesc"))
        .addText((input) =>
          input
            .setPlaceholder(cliPlaceholder)
            .setValue(this.plugin.deviceConfig.codexPath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.codexPath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName(t("settings.codexModelName"))
      .addText((input) =>
        input
          .setPlaceholder(modelPlaceholder)
          .setValue(this.plugin.settings.codexModel)
          .onChange(async (val) => {
            this.plugin.settings.codexModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.agyPathName"))
        .setDesc(t("settings.agyPathDesc"))
        .addText((input) =>
          input
            .setPlaceholder(cliPlaceholder)
            .setValue(this.plugin.deviceConfig.agyPath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.agyPath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName(t("settings.agyModelName"))
      .setDesc(t("settings.agyModelDesc"))
      .addText((input) =>
        input
          .setPlaceholder(modelPlaceholder)
          .setValue(this.plugin.settings.agyModel)
          .onChange(async (val) => {
            this.plugin.settings.agyModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.claudePathName"))
        .setDesc(t("settings.claudePathDesc"))
        .addText((input) =>
          input
            .setPlaceholder(cliPlaceholder)
            .setValue(this.plugin.deviceConfig.claudePath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.claudePath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName(t("settings.claudeModelName"))
      .setDesc(t("settings.claudeModelDesc"))
      .addText((input) =>
        input
          .setPlaceholder(modelPlaceholder)
          .setValue(this.plugin.settings.claudeModel)
          .onChange(async (val) => {
            this.plugin.settings.claudeModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.wbPathName"))
        .setDesc(t("settings.wbPathDesc"))
        .addText((input) =>
          input
            .setPlaceholder(cliPlaceholder)
            .setValue(this.plugin.deviceConfig.workbuddyPath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.workbuddyPath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName(t("settings.wbModelName"))
      .setDesc(t("settings.wbModelDesc"))
      .addText((input) =>
        input
          .setPlaceholder(modelPlaceholder)
          .setValue(this.plugin.settings.workbuddyModel)
          .onChange(async (val) => {
            this.plugin.settings.workbuddyModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.opencodePathName"))
        .setDesc(t("settings.opencodePathDesc"))
        .addText((input) =>
          input
            .setPlaceholder(cliPlaceholder)
            .setValue(this.plugin.deviceConfig.opencodePath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.opencodePath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName(t("settings.opencodeModelName"))
      .setDesc(t("settings.opencodeModelDesc"))
      .addText((input) =>
        input
          .setPlaceholder(modelPlaceholder)
          .setValue(this.plugin.settings.opencodeModel)
          .onChange(async (val) => {
            this.plugin.settings.opencodeModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.dshPathName"))
        .setDesc(t("settings.dshPathDesc"))
        .addText((input) =>
          input
            .setPlaceholder(cliPlaceholder)
            .setValue(this.plugin.deviceConfig.dshPath)
            .onChange(async (val) => {
              this.plugin.deviceConfig.dshPath = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName(t("settings.dshModelName"))
      .setDesc(t("settings.dshModelDesc"))
      .addText((input) =>
        input
          .setPlaceholder(modelPlaceholder)
          .setValue(this.plugin.settings.dshModel)
          .onChange(async (val) => {
            this.plugin.settings.dshModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.acpCommandName"))
        .setDesc(t("settings.acpCommandDesc"))
        .addText((input) =>
          input
            .setPlaceholder(t("settings.acpCommandPlaceholder"))
            .setValue(this.plugin.deviceConfig.acpCommand)
            .onChange(async (val) => {
              this.plugin.deviceConfig.acpCommand = val.trim();
              await this.plugin.saveDeviceConfig();
            })
        );
    }

    new Setting(containerEl)
      .setName(t("settings.acpModelName"))
      .setDesc(t("settings.acpModelDesc"))
      .addText((input) =>
        input
          .setPlaceholder(modelPlaceholder)
          .setValue(this.plugin.settings.acpModel)
          .onChange(async (val) => {
            this.plugin.settings.acpModel = val.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName(t("settings.sectionSync")).setHeading();

    new Setting(containerEl)
      .setName(t("settings.hydrateLinksName"))
      .setDesc(t("settings.hydrateLinksDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoHydrateWikilinks)
          .onChange(async (val) => {
            this.plugin.settings.autoHydrateWikilinks = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.hiddenCommentsName"))
      .setDesc(t("settings.hiddenCommentsDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoTriggerHiddenComments)
          .onChange(async (val) => {
            this.plugin.settings.autoTriggerHiddenComments = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.autoRelayName"))
      .setDesc(t("settings.autoRelayDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoRelayEnabled !== false)
          .onChange(async (val) => {
            this.plugin.settings.autoRelayEnabled = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.maxHopsName"))
      .setDesc(t("settings.maxHopsDesc"))
      .addText((input) =>
        input
          .setPlaceholder("0")
          .setValue(String(this.plugin.settings.defaultAutoRelayMaxHops ?? 0))
          .onChange(async (val) => {
            const n = Number(val.trim());
            if (!Number.isNaN(n) && n >= 0) {
              this.plugin.settings.defaultAutoRelayMaxHops = Math.floor(n);
              await this.plugin.saveSettings();
            }
          })
      );

    if (!isMobile) {
      new Setting(containerEl)
        .setName(t("settings.syncIntervalName"))
        .setDesc(t("settings.syncIntervalDesc"))
        .addText((input) =>
          input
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
}
