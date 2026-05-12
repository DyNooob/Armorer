"""Pydantic schemas for Armorer web API."""

from __future__ import annotations

from pydantic import BaseModel, Field


class InstallActionRequest(BaseModel):
    agent: str = Field(min_length=1)
    alias: str | None = None
    skipScan: bool = True


class RunActionRequest(BaseModel):
    agent: str = Field(min_length=1)
    mode: str = "background"
    command: str | None = None


class StopActionRequest(BaseModel):
    agent: str = Field(min_length=1)


class UninstallActionRequest(BaseModel):
    agent: str = Field(min_length=1)
    force: bool = True


class ChatRequest(BaseModel):
    prompt: str = Field(min_length=1)
    sessionId: str | None = None


class OpenClawChatRequest(BaseModel):
    prompt: str = Field(min_length=1)
    sessionId: str = Field(min_length=1)
    agent: str | None = None


class SettingsUpdateRequest(BaseModel):
    llm: dict | None = None
    daily_reports: dict | None = None
    telemetry: dict | None = None
    telegram: dict | None = None
    tailscale: dict | None = None
    security: dict | None = None
    restartTelegramGateway: bool | None = None


class VerifyLlmRequest(BaseModel):
    provider: str = ""
    model: str = ""
    api_key: str = ""
    base_url: str = ""
    api_format: str = ""


class OpenClawSetupApplyRequest(BaseModel):
    accessMode: str | None = None
    remoteHost: str | None = None
    provider: str = Field(min_length=1)
    model: str = Field(min_length=1)
    providerApiKey: str | None = None
    telegramEnabled: bool = True
    telegramMode: str | None = "proxy-webhook"
    telegramBotToken: str | None = None
    reuseArmorerTelegramIdentity: bool = False
    enabledSkills: list[str] | None = None
    webSearchProvider: str | None = "disabled"
    webSearchApiKey: str | None = None
    extraSecrets: dict[str, str] | None = None
    pairingCode: str | None = None


class NanoClawSetupApplyRequest(BaseModel):
    displayName: str = Field(min_length=1)
    agentName: str | None = None
    provider: str | None = "claude"
    model: str | None = None
    anthropicApiKey: str | None = None
    anthropicBaseUrl: str | None = None
    credentialGateway: str | None = "local"
    onecliApiHost: str | None = None
    onecliApiToken: str | None = None
    enabledChannels: list[str] | None = None
    telegramBotToken: str | None = None
    slackBotToken: str | None = None
    slackSigningSecret: str | None = None
    discordBotToken: str | None = None
    discordApplicationId: str | None = None
    discordPublicKey: str | None = None
    timezone: str | None = None
    buildContainer: bool = True
    initCliAgent: bool = True
    setupService: bool = False


class NanoClawProviderAddonInstallRequest(BaseModel):
    provider: str = Field(min_length=1)


class NanoClawTelegramPairRequest(BaseModel):
    intent: str | None = "main"


class OpenClawSecretSaveRequest(BaseModel):
    key: str = Field(min_length=1)
    value: str = Field(min_length=1)


class OpenClawProviderAuthStartRequest(BaseModel):
    provider: str = Field(min_length=1)


class OpenClawProviderAuthSubmitRequest(BaseModel):
    provider: str = Field(min_length=1)
    sessionId: str = Field(min_length=1)
    input: str = Field(min_length=1)


class OpenClawProviderAuthCancelRequest(BaseModel):
    provider: str = Field(min_length=1)
    sessionId: str | None = None
