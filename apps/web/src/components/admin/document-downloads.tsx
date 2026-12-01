'use client';

import { DownloadIcon } from 'lucide-react';

import { consoleButton } from '@/components/console/page';
import { useDownloadBatch, withBatch } from '@/components/admin/download-batch';
import { apiUrl } from '@/lib/api';

const DOCUMENT_FORMATS = ['pdf', 'docx'] as const;
const ALL_FORMATS = ['xlsx', 'csv', ...DOCUMENT_FORMATS] as const;
const FORMAT_LABEL = { xlsx: 'Excel', csv: 'CSV', pdf: 'PDF', docx: 'Word' } as const;

/**
 * The tab's records as a designed document (2026-11-21): one PDF and one Word download of the
 * same content. `path` is the API address without its extension, e.g.
 * `/events/e1/attendance/register`. With `tables`, also as Excel and CSV (2026-12-01).
 */
export function DocumentDownloads({
  path,
  label,
  tables = false,
}: {
  path: string;
  label: string;
  tables?: boolean;
}) {
  const batch = useDownloadBatch();
  return (
    <div
      role="group"
      aria-label={`Download ${label.toLowerCase()}`}
      className="flex flex-wrap items-center gap-2"
    >
      <span className="text-sm font-semibold text-corp-ink">{label}:</span>
      {(tables ? ALL_FORMATS : DOCUMENT_FORMATS).map((format) => (
        <a
          key={format}
          href={apiUrl(withBatch(`${path}.${format}`, batch))}
          download
          className={consoleButton({ variant: 'secondary', size: 'sm' })}
        >
          <DownloadIcon aria-hidden="true" /> {FORMAT_LABEL[format]}
        </a>
      ))}
    </div>
  );
}
