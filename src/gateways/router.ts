import type { Logger } from "../platform/log.ts";
import type { ApprovalAsk } from "../tools/approvals.ts";
import type { ApprovalDecision } from "../types.ts";

export interface ApprovalHandler {
  (request: Parameters<ApprovalAsk>[0], signal: AbortSignal): Promise<ApprovalDecision>;
}

export interface GatewayHandler {
  approval: ApprovalHandler;
  deliver: (chatKey: string, text: string) => Promise<void> | void;
}

/** Routes approvals and cron/job deliveries to the gateway owning the chat key. */
export class GatewayRouter {
  private telegram: GatewayHandler | null = null;
  private web: GatewayHandler | null = null;

  constructor(private readonly logger: Logger) {}

  registerTelegram(handler: GatewayHandler | null): void {
    this.telegram = handler;
  }

  registerWeb(handler: GatewayHandler | null): void {
    this.web = handler;
  }

  readonly ask: ApprovalAsk = async (request, signal): Promise<ApprovalDecision> => {
    const key = request.chatKey;
    if (key === undefined || key === "") {
      this.logger.warn("approval_denied_no_chat", { tool: request.tool, session: request.sessionId });
      return "deny";
    }
    if (key.startsWith("tg:") && this.telegram !== null) {
      return this.telegram.approval(request, signal);
    }
    if ((key === "web:main" || key.startsWith("web:")) && this.web !== null) {
      return this.web.approval(request, signal);
    }
    this.logger.warn("approval_denied_no_interface", { chat: key, tool: request.tool });
    return "deny";
  };

  async deliver(chatKey: string, text: string): Promise<void> {
    if (text === "") return;
    if (chatKey.startsWith("tg:") && this.telegram !== null) {
      await this.telegram.deliver(chatKey, text);
      return;
    }
    if ((chatKey === "web:main" || chatKey.startsWith("web:")) && this.web !== null) {
      await this.web.deliver(chatKey, text);
      return;
    }
    this.logger.warn("deliver_no_route", { chat: chatKey });
  }
}
