/**
 * Remote Desktop Agent - connects to a lightweight agent running on a target computer.
 * The agent is a single EXE that exposes HTTP/HTTPS endpoints for screenshot, mouse, and keyboard control.
 * Supports both direct LAN connections (host:port) and tunnel URLs (https://xxx.trycloudflare.com).
 */

import { logger } from '@main/logger';
import { BaseRemoteComputer } from './shared';

interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

export class RemoteDesktopComputer extends BaseRemoteComputer {
  private baseUrl: string;

  /**
   * @param urlOrHost - Full URL (https://xxx.trycloudflare.com) or IP/hostname
   * @param port - port (only used when urlOrHost is a hostname, default 5800)
   */
  constructor(
    urlOrHost: string,
    port = 5800,
  ) {
    super();
    if (urlOrHost.startsWith('http://') || urlOrHost.startsWith('https://')) {
      this.baseUrl = urlOrHost.replace(/\/+$/, '');
    } else {
      this.baseUrl = `http://${urlOrHost}:${port}`;
    }
    logger.info(`[RemoteDesktopComputer] connecting to ${this.baseUrl}`);
  }

  private async apiGet<T>(path: string): Promise<ApiResponse<T>> {
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status}: ${res.statusText}` };
      }
      const data = (await res.json()) as T;
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  private async apiPost<T>(path: string, body: unknown): Promise<ApiResponse<T>> {
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok && res.status !== 204) {
        return { ok: false, error: `HTTP ${res.status}: ${res.statusText}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async getScreenSize(): Promise<{ width: number; height: number }> {
    const resp = await this.apiGet<{ width: number; height: number }>('/screen-size');
    if (!resp.ok || !resp.data) {
      throw new Error(`[RemoteDesktopComputer] getScreenSize failed: ${resp.error}`);
    }
    return resp.data;
  }

  async takeScreenshot(): Promise<string> {
    const resp = await this.apiGet<{ base64: string }>('/screenshot');
    if (!resp.ok || !resp.data) {
      throw new Error(`[RemoteDesktopComputer] screenshot failed: ${resp.error}`);
    }
    return resp.data.base64;
  }

  async moveMouse(x: number, y: number): Promise<void> {
    const resp = await this.apiPost('/move', { x, y });
    if (!resp.ok) {
      throw new Error(`[RemoteDesktopComputer] moveMouse failed: ${resp.error}`);
    }
  }

  async clickMouse(
    x: number,
    y: number,
    button: 'Left' | 'Right' | 'Middle' | 'DoubleLeft',
    _press: boolean,
    _release: boolean,
  ): Promise<void> {
    const btnMap: Record<string, string> = {
      Left: 'left',
      Right: 'right',
      Middle: 'middle',
      DoubleLeft: 'double',
    };
    const resp = await this.apiPost('/click', {
      x,
      y,
      button: btnMap[button] || 'left',
    });
    if (!resp.ok) {
      throw new Error(`[RemoteDesktopComputer] clickMouse failed: ${resp.error}`);
    }
  }

  async dragMouse(
    sourceX: number,
    sourceY: number,
    targetX: number,
    targetY: number,
  ): Promise<void> {
    const resp = await this.apiPost('/drag', {
      sourceX,
      sourceY,
      targetX,
      targetY,
    });
    if (!resp.ok) {
      throw new Error(`[RemoteDesktopComputer] dragMouse failed: ${resp.error}`);
    }
  }

  async pressKey(key: string): Promise<void> {
    const resp = await this.apiPost('/hotkey', { key });
    if (!resp.ok) {
      throw new Error(`[RemoteDesktopComputer] pressKey failed: ${resp.error}`);
    }
  }

  async typeText(text: string): Promise<void> {
    const resp = await this.apiPost('/type', { text });
    if (!resp.ok) {
      throw new Error(`[RemoteDesktopComputer] typeText failed: ${resp.error}`);
    }
  }

  async scroll(
    x: number,
    y: number,
    direction: 'Up' | 'Down' | 'Left' | 'Right',
  ): Promise<void> {
    const resp = await this.apiPost('/scroll', {
      x,
      y,
      direction: direction.toLowerCase(),
    });
    if (!resp.ok) {
      throw new Error(`[RemoteDesktopComputer] scroll failed: ${resp.error}`);
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.getScreenSize();
      return true;
    } catch {
      return false;
    }
  }
}
