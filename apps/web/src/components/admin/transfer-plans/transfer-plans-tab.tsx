'use client';

import type { EventDetail } from '@mbc/shared';
import { useState } from 'react';

import { TabStrip } from '@/components/console/tabs';
import { TransferPlanModeSetting } from '@/components/admin/event-setup/transfer-plan-mode-setting';
import { TransferPlanVisibilitySetting } from '@/components/admin/event-setup/transfer-plan-visibility-setting';

import { FollowUpsSection } from './follow-ups-section';
import { MeasuresReport } from './measures-report';
import { TransferPlansManager } from './transfer-plans-manager';

type Section = 'plans' | 'measures' | 'follow-ups' | 'plan-settings';

const SECTIONS: ReadonlyArray<{ id: Section; label: string }> = [
  { id: 'plans', label: 'Plans' },
  { id: 'measures', label: 'Measures and results' },
  { id: 'follow-ups', label: 'Follow-ups' },
  { id: 'plan-settings', label: 'Settings' },
];

/**
 * The organisers' Transfer plans tab in four parts (2026-12-02): it used to hold the settings, the
 * figures, the sessions, the reference questions, the plans, the measures and the follow-ups on
 * one page. The plans come first; the rest is one tap away.
 */
export function TransferPlansTab({
  event,
  onSaved,
}: {
  event: EventDetail;
  onSaved: (event: EventDetail) => void;
}) {
  const [section, setSection] = useState<Section>('plans');
  return (
    <div className="space-y-6">
      <TabStrip
        label="Transfer plan sections"
        tabs={SECTIONS}
        current={section}
        onChoose={setSection}
      />
      <div role="tabpanel" id={`panel-${section}`} aria-labelledby={`tab-${section}`}>
        {section === 'plans' ? <TransferPlansManager event={event} section="plans" /> : null}
        {section === 'measures' ? <MeasuresReport eventId={event.id} slug={event.slug} /> : null}
        {section === 'follow-ups' ? <FollowUpsSection event={event} onSaved={onSaved} /> : null}
        {section === 'plan-settings' ? (
          <div className="space-y-8">
            <TransferPlanModeSetting event={event} onSaved={onSaved} />
            <TransferPlanVisibilitySetting event={event} onSaved={onSaved} />
            <TransferPlansManager event={event} section="settings" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
