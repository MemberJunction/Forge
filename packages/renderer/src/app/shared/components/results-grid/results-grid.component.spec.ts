/**
 * Regression specs for ResultsGridComponent clipboard operations (Issue #20).
 *
 * Every clipboard write must await `navigator.clipboard.writeText()` inside a
 * try/catch block so that:
 *   1. No success notification is shown before the Promise resolves.
 *   2. Rejections (or a missing `navigator.clipboard`) surface an error
 *      notification instead of silently swallowing the failure and showing a
 *      false success message.
 *
 * Instantiates `ResultsGridComponent` via `Injector.create` +
 * `runInInjectionContext` to stay under the repo's Vitest+node config without
 * pulling in jsdom or Angular's Karma/TestBed stack.
 */
import '@angular/compiler';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResultSet } from '@mj-forge/shared';
import { DEFAULT_SETTINGS } from '@mj-forge/shared';
import { ResultsGridComponent } from './results-grid.component';
import { NotificationService } from '../../../core/services/notification.service';
import { IpcService } from '../../../core/services/ipc.service';
import { SettingsService } from '../../../core/services/settings.service';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface NotificationSpy {
  info: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  success: ReturnType<typeof vi.fn>;
  warning: ReturnType<typeof vi.fn>;
}

interface MockColumn {
  getColId: () => string;
  getColDef: () => { headerName?: string };
}

interface MockGridApi {
  getSelectedRows: () => Record<string, unknown>[];
  getDisplayedRowCount: () => number;
  getDisplayedRowAtIndex: (index: number) => { data: Record<string, unknown> } | undefined;
  getAllDisplayedColumns: () => MockColumn[];
}

interface HarnessOptions {
  ipcAvailable?: boolean;
  selectedRows?: Record<string, unknown>[];
  displayedRows?: Record<string, unknown>[];
  columns?: { id: string; headerName?: string }[];
  resultSet?: ResultSet;
  tableName?: string;
}

const SAMPLE_RESULT_SET: ResultSet = {
  columns: [
    { name: 'id', type: 'int', nullable: false },
    { name: 'name', type: 'nvarchar', nullable: false },
  ],
  rows: [
    { id: 1, name: 'Alpha' },
    { id: 2, name: 'Beta' },
  ],
  rowCount: 2,
};

function createHarness(options: HarnessOptions = {}) {
  const notification: NotificationSpy = {
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  };

  const ipcStub = {
    isAvailable: options.ipcAvailable ?? false,
  };

  const settingsStub = {
    gridSettings: signal(DEFAULT_SETTINGS.grid),
  };

  const hostStub = {
    nativeElement: {
      contains: () => true,
    },
  };

  const injector = Injector.create({
    providers: [
      { provide: NotificationService, useValue: notification },
      { provide: IpcService, useValue: ipcStub },
      { provide: SettingsService, useValue: settingsStub },
      { provide: ElementRef, useValue: hostStub },
    ],
  });

  const component = runInInjectionContext(injector, () => new ResultsGridComponent());
  component.resultSet = options.resultSet ?? SAMPLE_RESULT_SET;
  component.tableName = options.tableName ?? 'products';

  const displayedRows = options.displayedRows ?? SAMPLE_RESULT_SET.rows;
  const selectedRows = options.selectedRows ?? [SAMPLE_RESULT_SET.rows[0]];
  const columns = options.columns ?? [
    { id: 'rowNumber', headerName: '#' },
    { id: 'id', headerName: 'id' },
    { id: 'name', headerName: 'name' },
  ];

  const mockGridApi: MockGridApi = {
    getSelectedRows: () => selectedRows,
    getDisplayedRowCount: () => displayedRows.length,
    getDisplayedRowAtIndex: (index: number) =>
      displayedRows[index] ? { data: displayedRows[index] } : undefined,
    getAllDisplayedColumns: () =>
      columns.map(col => ({
        getColId: () => col.id,
        getColDef: () => ({ headerName: col.headerName }),
      })),
  };

  Reflect.set(component, 'gridApi', mockGridApi);

  return { component, notification };
}

function setContextMenuCell(
  component: ResultsGridComponent,
  row: Record<string, unknown>,
  column: string
): void {
  component.contextMenuPosition.set({ x: 100, y: 200 });
  Reflect.set(component, 'contextMenuCell', { row, column });
}

describe('ResultsGridComponent — clipboard operations await Promise & handle errors', () => {
  let originalClipboardDescriptor: PropertyDescriptor | undefined;
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'clipboard'
    );
    writeTextMock = vi.fn(() => Promise.resolve());
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(globalThis.navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      Reflect.deleteProperty(globalThis.navigator, 'clipboard');
    }
    vi.restoreAllMocks();
  });

  describe('copySelectedToClipboard()', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      const pending = component.copySelectedToClipboard();

      expect(writeTextMock).toHaveBeenCalledTimes(1);
      expect(writeTextMock).toHaveBeenCalledWith('id\tname\n1\tAlpha');
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Copied 1 row to clipboard (TSV)');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Document is not focused'));

      const { component, notification } = createHarness();
      await component.copySelectedToClipboard();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error).toHaveBeenCalledWith(
        'Failed to copy to clipboard',
        'Document is not focused'
      );
    });

    it('handles non-Error rejections without throwing', async () => {
      writeTextMock.mockRejectedValueOnce('denied');

      const { component, notification } = createHarness();
      await component.copySelectedToClipboard();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error).toHaveBeenCalledWith('Failed to copy to clipboard', undefined);
    });

    it('notifies "No rows to copy" without touching the clipboard when there are no rows', async () => {
      const { component, notification } = createHarness({ selectedRows: [], displayedRows: [] });
      await component.copySelectedToClipboard();

      expect(writeTextMock).not.toHaveBeenCalled();
      expect(notification.info).toHaveBeenCalledWith('No rows to copy');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('handles rejection when copying all displayed rows (no selection) with JSON override', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Clipboard permission denied'));

      const { component, notification } = createHarness({ selectedRows: [] });
      await component.copySelectedToClipboard({ format: 'json' });

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });

    it('shows an error notification when navigator.clipboard is unavailable', async () => {
      Object.defineProperty(globalThis.navigator, 'clipboard', {
        value: undefined,
        configurable: true,
        writable: true,
      });

      const { component, notification } = createHarness();
      await component.copySelectedToClipboard();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('exportSqlInsert() clipboard fallback', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness({ ipcAvailable: false });
      const pending = component.exportSqlInsert();

      expect(writeTextMock).toHaveBeenCalledTimes(1);
      expect(writeTextMock.mock.calls[0]?.[0]).toContain(
        "INSERT INTO [products] ([id], [name]) VALUES (1, N'Alpha');"
      );
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('SQL INSERT statements copied to clipboard');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Payload too large'));

      const { component, notification } = createHarness({ ipcAvailable: false });
      await component.exportSqlInsert();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyCellValue()', () => {
    it('awaits navigator.clipboard.writeText() before showing success and closes the context menu', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      const pending = component.copyCellValue();

      expect(component.contextMenuPosition()).toBeNull();
      expect(writeTextMock).toHaveBeenCalledWith('Alpha');
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Cell value copied');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Permission denied'));

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      await component.copyCellValue();

      expect(component.contextMenuPosition()).toBeNull();
      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyRowAsJson()', () => {
    it('awaits navigator.clipboard.writeText() before showing success and closes the context menu', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      const pending = component.copyRowAsJson();

      expect(component.contextMenuPosition()).toBeNull();
      expect(writeTextMock).toHaveBeenCalledWith(JSON.stringify({ id: 1, name: 'Alpha' }, null, 2));
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Row copied as JSON');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Window lost focus'));

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      await component.copyRowAsJson();

      expect(component.contextMenuPosition()).toBeNull();
      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyRowAsSql()', () => {
    it('awaits navigator.clipboard.writeText() before showing success and closes the context menu', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      const pending = component.copyRowAsSql();

      expect(component.contextMenuPosition()).toBeNull();
      expect(writeTextMock).toHaveBeenCalledWith(
        "INSERT INTO [products] ([id], [name]) VALUES (1, N'Alpha');"
      );
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Row copied as INSERT statement');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Clipboard unavailable'));

      const { component, notification } = createHarness();
      setContextMenuCell(component, { id: 1, name: 'Alpha' }, 'name');

      await component.copyRowAsSql();

      expect(component.contextMenuPosition()).toBeNull();
      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyPreviewValue()', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      component.selectedCell.set({ column: 'notes', type: 'nvarchar', value: 'Long preview text' });

      const pending = component.copyPreviewValue();

      expect(writeTextMock).toHaveBeenCalledWith('Long preview text');
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Value copied to clipboard');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Clipboard write failed'));

      const { component, notification } = createHarness();
      component.selectedCell.set({ column: 'notes', type: 'nvarchar', value: 'Long preview text' });

      await component.copyPreviewValue();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });

  describe('copyJson()', () => {
    it('awaits navigator.clipboard.writeText() before showing the success notification', async () => {
      const deferred = createDeferred<void>();
      writeTextMock.mockReturnValueOnce(deferred.promise);

      const { component, notification } = createHarness();
      const pending = component.copyJson();

      expect(writeTextMock).toHaveBeenCalledWith(JSON.stringify(SAMPLE_RESULT_SET.rows, null, 2));
      expect(notification.info).not.toHaveBeenCalled();

      deferred.resolve();
      await pending;

      expect(notification.info).toHaveBeenCalledTimes(1);
      expect(notification.info).toHaveBeenCalledWith('Results copied as JSON');
      expect(notification.error).not.toHaveBeenCalled();
    });

    it('shows an error notification instead of success when writeText() rejects', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Permission denied'));

      const { component, notification } = createHarness();
      await component.copyJson();

      expect(notification.info).not.toHaveBeenCalled();
      expect(notification.error).toHaveBeenCalledTimes(1);
      expect(notification.error.mock.calls[0]?.[0]).toBe('Failed to copy to clipboard');
    });
  });
});
