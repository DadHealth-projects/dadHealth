import PDFDocument from 'pdfkit';
import streamJson from 'stream-json';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream, readFileSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as yieldTurn } from 'node:timers/promises';

// Version 2 remains pinned for existing email attachment retries.
// Version 3 packs saved fields into readable records and leaves raw telemetry in JSON.
export const PDF_PRESENTATION_VERSION = 4;
const fontFiles = [
  () => readFileSync(join(process.cwd(), 'public/fonts/privacy-export/Barlow-Regular.ttf')),
  () => readFileSync(join(process.cwd(), 'public/fonts/privacy-export/NotoSans-Regular.ttf')),
  () => readFileSync(join(process.cwd(), 'public/fonts/privacy-export/NotoEmoji-Regular.ttf')),
  () => readFileSync(join(process.cwd(), 'public/fonts/privacy-export/NotoSansArabic-Regular.ttf')),
  () => readFileSync(join(process.cwd(), 'public/fonts/privacy-export/NotoSansCJKsc-Regular.otf')),
];
const labels: Record<string, string> = {
  generatedAt: 'Captured on', formatVersion: 'Data format version', fieldExplanations: 'About your data',
  sections: 'Your saved information', journal_entries: 'Journal entries', check_ins: 'Daily check-ins',
  user_profile: 'Account profile', activity_logs: 'Activities', photoManifest: 'Photo manifest',
  sharedCalendars: 'Shared calendar associations', content: 'Entry text', prompt: 'Journal prompt',
  mood_value: 'Saved mood value', created_at: 'Created on', updated_at: 'Updated on',
  user_id: 'Account identifier', id: 'Record identifier', mind_plan_actions: 'Mind plan actions',
};
// Exact top-level capture sections, corresponding to the analytics SQL wrappers.
// Consent and billing choices are saved user preferences and are NOT excluded.
const jsonOnlySections = new Set([
  'optionalAnalytics', 'posthogProfiles', 'analyticsExportCoverage',
  'analyticsSuppressionKeys', 'analyticsReturnCohort', 'analyticsRecovery', 'analyticsExposure',
]);
const readableLabels: Record<string, string> = {
  optionalAnalyticsConsent: 'Analytics consent', billingAnalyticsChoice: 'Billing analytics preference',
  imported_workouts: 'Imported workouts', weight_logs: 'Weight history', weight_preferences: 'Weight preferences',
  sleep_logs: 'Sleep history', steps_logs: 'Steps history', body_metrics: 'Body measurements',
};
// Explicit user-facing columns for the readable PDF.
const reportColumns: Record<string, Record<string, string>> = {
  likes: {
    created_at: 'Liked on',
  },
  comment_likes: {
    created_at: 'Liked on',
  },
  notification_inbox_events: {
    created_at: 'Received on',
    type: 'Notification',
    read_at: 'Read on',
  },
  sharedCalendars: {
    role: 'Calendar role',
  },
  photoManifest: {
    createdAt: 'Uploaded on',
  },
  present_dad_preferences: {
    intro_seen_at: 'Introduction viewed on',
  },
  scoring_timezone_history: {
    timezone: 'Time zone',
    effective_week_start: 'Effective week',
  },

  dad_dates: {
    name: 'Activity',
    age_range: 'Age range',
    budget: 'Budget',
    description: 'Description',
  },
  mind_plan_completions: {
    completed_on: 'Date',
    action_number: 'Action completed',
  },
  mind_plans: {
    started_on: 'Started on',
    action_summary: 'Planned actions',
  },
  earned_badges: {
    earned_at: 'Date earned',
  },
  weekly_challenge_participants: {
    joined_at: 'Joined on',
    completed_at: 'Completed on',
  },
  weekly_report_snapshots: {
    reporting_week_start: 'Week beginning',
    mind_score: 'Mind score',
    body_score: 'Body score',
    bond_score: 'Bond score',
  },
  user_saved_recipes: {
    saved_at: 'Saved on',
  },
  workout_completions: {
    completed_at: 'Completed on',
  },
  dad_day_searches: {
    searched_at: 'Date',
    budget: 'Budget',
    result_count: 'Results',
  },
  user_streak_freezes: {
    week_start: 'Week beginning',
    missed_date: 'Missed date',
  },
  community_reports: {
    created_at: 'Date',
    reason: 'Reason',
    explanation: 'Explanation',
  },

  user_profile: {
    display_name: 'Name',
    parent_type: 'Parent type',
    timezone: 'Time zone',
    created_at: 'Member since',
  },
  posts: {
    created_at: 'Date',
    tag: 'Topic',
    content: 'Post',
  },
  comments: {
    createdAt: 'Date',
    content: 'Comment',
  },
  milestones: {
    date: 'Date',
    tag: 'Category',
    text: 'Milestone',
  },
  workouts: {
    title: 'Workout',
    duration_mins: 'Minutes',
    exercise_summary: 'Exercises',
  },
  mind_reset_sessions: {
    activity_date: 'Date',
    active_seconds: 'Duration',
  },
  present_dad_sessions: {
    started_at: 'Date',
    status: 'Status',
    completed_duration_seconds: 'Duration',
  },
  subscription_entitlements: {
    plan: 'Plan',
    status: 'Status',
    provider: 'Provider',
    current_period_end: 'Current period ends',
    auto_renews: 'Automatic renewal',
  },
  optionalAnalyticsConsent: {
    createdAt: 'Consent given',
    withdrawnAt: 'Consent withdrawn',
  },
  billingAnalyticsChoice: {
    granted: 'Consent granted',
    grantedAt: 'Date granted',
    updatedAt: 'Last updated',
  },
  user_streaks: {
    streak_count: 'Streak',
    last_activity_date: 'Last activity',
  },

  weight_logs: {
    logged_at: 'Date',
    weight_kg: 'Weight (kg)',
    source: 'Source',
  },
  weight_preferences: {
    weight_unit: 'Preferred weight unit',
  },
  body_metrics: {
    recorded_at: 'Date',
    metric_type: 'Measurement',
    value: 'Value',
    source: 'Source',
  },
  sleep_logs: {
    date: 'Date',
    hours: 'Hours',
    quality: 'Quality',
    source: 'Source',
  },
  mood_logs: {
    date: 'Date',
    mood_value: 'Mood',
    energy_level: 'Energy',
    stress_level: 'Stress',
    connection_level: 'Connection',
  },
  imported_workouts: {
    started_at: 'Date',
    activity_type: 'Activity',
    duration_seconds: 'Duration',
    provider: 'Source',
  },
  activity_logs: {
    activity_date: 'Date',
    activity_type: 'Activity',
    duration_minutes: 'Minutes',
    intensity: 'Intensity',
    notes: 'Notes',
  },
  workout_sessions: {
    performed_at: 'Date',
    exercise_name: 'Exercise',
    duration_minutes: 'Minutes',
    calories: 'Calories',
  },
  bond_logs: {
    created_at: 'Date',
    activity_type: 'Activity',
    minutes: 'Minutes',
    quality: 'Quality',
  },
  journal_entries: {
    created_at: 'Date',
    prompt: 'Prompt',
    content: 'Entry',
    tag: 'Tag',
  },
  meal_plans: {
    created_at: 'Date',
    name: 'Meal plan',
    meal_summary: 'Meals',
    kcal: 'Calories',
  },
  notification_preferences: {
    notification_type: 'Notification',
    enabled: 'Enabled',
    send_time: 'Time',
  },
  user_integrations: {
    provider: 'Health service',
    connected_at: 'Connected on',
  },
};

export function exportFieldLabel(key: string) {
  return labels[key] ?? key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
}

/** Incremental JSON tokens, bounded text blocks, one PDF page at a time.
 * Private output is spooled to disk, not accumulated as a giant Buffer.
 * Caller MUST dispose in finally, including cancelled downloads.
 */
export class PdfRenderDeadlineError extends Error {}

export async function renderExportPdf(chunks: AsyncIterable<string>, generatedAt: string, signal?: AbortSignal, deadline?: number, presentationVersion: number = PDF_PRESENTATION_VERSION) {
  if (![2, 3, PDF_PRESENTATION_VERSION].includes(presentationVersion)) throw new Error('Unknown PDF presentation');
  const compact = presentationVersion >= 3;
  const tableReport = presentationVersion === 4;
  const checkBudget = () => {
    signal?.throwIfAborted();
    if (deadline !== undefined && Date.now() >= deadline) throw new PdfRenderDeadlineError('PDF render budget exceeded');
  };
  checkBudget();
  const captured = new Date(generatedAt);
  if (!Number.isFinite(captured.getTime())) throw new Error('Invalid capture timestamp');
  const dir = await mkdtemp(join(tmpdir(), 'dadhealth-export-'));
  const path = join(dir, 'report.pdf');
  const dispose = () => rm(dir, { recursive: true, force: true });
  const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: false, fontLayoutCache: false, font: fontFiles[0](),
    info: { Title: 'Your Dad Health data', Author: 'Dad Health', CreationDate: captured, ModDate: captured },
    compress: true });
  const output = createWriteStream(path, { mode: 0o600 });
  let outputError: unknown;
  const writing = pipeline(doc, output).catch(error => { outputError = error; });
  const abort = () => doc.destroy(new Error('Export cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  const input = Readable.from(chunks);
  const tokens = streamJson.parser({ packKeys: true, streamKeys: false, packStrings: false, packNumbers: false });
  const parsing = pipeline(input, tokens).catch(error => { tokens.destroy(error); });
  try {
    const fonts = fontFiles.map((read, i) => {
      doc.registerFont(`privacy-${i}`, read()); doc.font(`privacy-${i}`);
      return { name: `privacy-${i}`, font: doc._font.font };
    });
    doc.registerFont('heading', readFileSync(join(process.cwd(), 'public/fonts/privacy-export/BarlowCondensed-Bold.ttf')));
    const headingFont = { name: 'heading', font: (doc.font('heading'), doc._font.font) };
    let page = 0;
    const bottom = doc.page.height - 60;
    let cursor = 48;
    const pageBackground = () => {
      page++;
      doc.rect(0, 0, doc.page.width, doc.page.height).fill('#0A0A0A');
      doc.moveTo(48, doc.page.height - 45).lineTo(doc.page.width - 48, doc.page.height - 45).strokeColor('#303030').stroke();
      doc.font('privacy-0').fontSize(9).fillColor('#D9D9D9')
        .text(`Dad Health - Personal information | Page ${page}`, 48, doc.page.height - 33, { lineBreak: false });
      cursor = 48;
    };
    doc.on('pageAdded', pageBackground); pageBackground();
    const Segmenter = (Intl as unknown as { Segmenter: new (locale: string, options: { granularity: string }) => {
      segment(value: string): Iterable<{ segment: string }>;
    } }).Segmenter;
    const segmenter = new Segmenter('en', { granularity: 'grapheme' });
    type Run = { font: string; text: string; width: number };
    type Line = { runs: Run[]; size: number; height: number; heading: boolean };
    const width = doc.page.width - 132;
    const pending: Line[] = [];
    const widths = new Map<string, number>();
    const glyphs = new Map<string, { name: string; rendered: string }>();
    let context = 'Saved information';
    // Bounded field fragments and explicit line layout keep cards off the footer.
    // No automatic font shrinking, buffered PDF pages or whole-record materialization.
    function lines(value: string, size: number, heading: boolean, maxWidth = width): Line[] {
      const result: Line[] = [];
      let runs: Run[] = [], used = 0;
      const finish = () => { result.push({ runs, size, height: compact ? size + 4 : heading ? size + 6 : 18, heading }); runs = []; used = 0; };
      const preferred = heading ? [headingFont, ...fonts] : fonts;
      function add(part: string) {
        for (const { segment } of segmenter.segment(part)) {
          const glyphKey = `${heading}:${segment}`;
          let glyph = glyphs.get(glyphKey);
          if (!glyph) {
            const points = Array.from(segment);
            const font = preferred.find(f => points.every(c => f.font.hasGlyphForCodePoint(c.codePointAt(0))));
            glyph = { name: font?.name ?? 'privacy-0', rendered: font ? segment :
              `[${points.map(c => `U+${c.codePointAt(0)!.toString(16).toUpperCase()}`).join(' ')}]` };
            if (glyphs.size >= 4096) glyphs.clear();
            glyphs.set(glyphKey, glyph);
          }
          const { name, rendered } = glyph;
          const metricKey = `${name}:${size}:${rendered}`;
          let w = widths.get(metricKey);
          if (w === undefined) {
            w = doc.font(name).fontSize(size).widthOfString(rendered);
            if (widths.size >= 4096) widths.clear();
            widths.set(metricKey, w);
          }
          if (used + w > maxWidth && runs.length) finish();
          const last = runs.at(-1);
          if (last?.font === name) { last.text += rendered; last.width += w; }
          else runs.push({ font: name, text: rendered, width: w });
          used += w;
        }
      }
      for (const part of (value || '(Empty text)').split(/(\r\n|\n|\r|[^\S\r\n]+)/)) {
        if (!part) continue;
        if (/^[\r\n]+$/.test(part)) { finish(); continue; }
        const normalized = part.replace(/\t/g, '    ');
        // Move complete words when possible; very long identifiers wrap safely.
        const estimateKey = `word:${heading}:${size}:${normalized}`;
        let estimate = widths.get(estimateKey);
        if (estimate === undefined) {
          estimate = doc.font(heading ? 'heading' : 'privacy-0').fontSize(size).widthOfString(normalized);
          if (widths.size >= 4096) widths.clear();
          widths.set(estimateKey, estimate);
        }
        if (!/^\s+$/.test(normalized) && used && used + estimate > maxWidth) finish();
        add(normalized);
      }
      if (runs.length || !result.length) finish();
      return result;
    }
    // The compact path shares the tested Unicode/grapheme wrapper, but
    // avoids card padding. Consecutive short sibling fields share a row;
    // large values are streamed in the same bounded fragments as v2.
    let compactRow = '', rowDepth = 0, compactContext = 'Saved information';
    function compactText(value: string, size: number, indent: number, heading: boolean) {
      const x = 48 + Math.min(Math.max(indent, 0), 4) * 10;
      const maxWidth = doc.page.width - 48 - x;
      const body = lines(value, size, heading, maxWidth);
      for (const line of body) {
        if (cursor + line.height + (heading ? 15 : 0) > bottom) {
          doc.addPage();
          // A small continued header keeps long records understandable.
          if (!heading) {
            for (const label of lines(compactContext + ' (continued)', 11, true, doc.page.width - 96)) {
              let lx = 48;
              for (const run of label.runs) {
                doc.font(run.font).fontSize(label.size).fillColor('#C8F55A').text(run.text, lx, cursor, { lineBreak: false });
                lx += run.width;
              }
              cursor += label.height;
            }
            cursor += 4;
          }
        }
        let lx = x;
        for (const run of line.runs) {
          doc.font(run.font).fontSize(line.size).fillColor(heading ? '#C8F55A' : '#FFFFFF')
            .text(run.text, lx, cursor, { lineBreak: false });
          lx += run.width;
        }
        cursor += line.height;
      }
      cursor += heading ? 3 : 2;
    }
    // Version 4: bounded, readable tables using existing fonts.
    let reportSection = '';
    let reportRow: Record<string, string> = {};

    function reportValue(key: string, value: string) {
      if ([
        'duration_seconds',
        'active_seconds',
        'completed_duration_seconds',
      ].includes(key) && value.trim() !== '') {
        const seconds = Number(value);
        if (Number.isFinite(seconds) && seconds >= 0) {
          const minutes = Math.floor(seconds / 60);
          const remaining = Math.round(seconds % 60);
          return [
            minutes ? minutes + ' min' : '',
            remaining ? remaining + ' sec' : '',
          ].filter(Boolean).join(' ') || '0 sec';
        }
      }

      if ([
        'metric_type', 'status', 'quality',
        'notification_type', 'intensity',
        'parent_type',
      ].includes(key) &&
          /^[a-z][a-z0-9_ ]*$/.test(value)) {
        return value.replace(/_/g, ' ')
          .replace(/^./, char => char.toUpperCase());
      }

      if (value === 'No saved value (null)') return 'Not recorded';
      if (value === 'True') return 'Yes';
      if (value === 'False') return 'No';
      if (key === 'source' || key === 'provider') {
        return ({
          apple_health: 'Apple Health',
          health_connect: 'Health Connect',
          manual: 'Manual entry',
        } as Record<string, string>)[value] ?? value;
      }
      if (key === 'weight_unit') {
        return ({
          kg: 'Kilograms',
          lb: 'Pounds',
          st: 'Stone',
        } as Record<string, string>)[value] ?? value;
      }
      if (
        value.length >= 10 &&
        value[4] === '-' &&
        value[7] === '-' &&
        (value.length === 10 || value[10] === 'T')
      ) {
        const date = new Date(value);
        if (Number.isFinite(date.getTime())) {
          return new Intl.DateTimeFormat('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric',
            timeZone: 'UTC',
            ...(value.includes('T') ? {
              hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
            } : {}),
          }).format(date);
        }
      }
      return value;
    }

    function reportCells(values: string[], header = false) {
      const cellWidth = (doc.page.width - 96) / values.length;
      const cells = values.map(value =>
        lines(value, 10, header, cellWidth - 12));
      const height = Math.max(...cells.map(cell =>
        cell.reduce((sum, line) => sum + line.height, 0))) + 12;

      doc.rect(48, cursor, doc.page.width - 96, height)
        .fill(header ? '#242424' : '#151515');

      cells.forEach((cell, index) => {
        let y = cursor + 6;
        for (const line of cell) {
          let x = 54 + index * cellWidth;
          for (const run of line.runs) {
            doc.font(run.font).fontSize(line.size)
              .fillColor(header ? '#C8F55A' : '#FFFFFF')
              .text(run.text, x, y, { lineBreak: false });
            x += run.width;
          }
          y += line.height;
        }
      });

      cursor += height + 2;
    }

    const reportSections = new Map<string, {
      total: number;
      rows: Record<string, string>[];
    }>();

    const profileDetails: Record<string, string> = {};
    const profileFields: Record<string, string> = {
      pronouns: 'Pronouns',
      challenge: 'Current challenge',
      commitment: 'Commitment',
      child_age_band: 'Child age group',
      custody_pattern: 'Parenting arrangement',
      custody_arrangement: 'Custody arrangement',
      current_support: 'Current support',
      dad_years: 'Years as a dad',
      goals: 'Goals',
      kids_ages: "Children's ages",
    };

    function reportRecord() {
      const columns = reportColumns[reportSection];
      if (columns) {
        let section = reportSections.get(reportSection);
        if (!section) {
          section = { total: 0, rows: [] };
          reportSections.set(reportSection, section);
        }
        section.total++;
        if (section.rows.length < 30 &&
            Object.keys(reportRow).length) {
          section.rows.push(reportRow);
        }
      }
      reportRow = {};
    }

    function renderReportSections() {
      const sections = Array.from(reportSections.entries());
      const availableHeight =
        (bottom - cursor - 30) + 19 * (bottom - 78);

      // Reserve space for every populated section.
      const sectionBudget = availableHeight /
        Math.max(1, sections.length);

      for (const [name, section] of sections) {
        checkBudget();
        const columns = reportColumns[name];
        const keys = Object.keys(columns);
        const cellWidth = (doc.page.width - 96) / keys.length;
        let used = 100;
        let shown = 0;

        function rowHeight(values: string[]) {
          return Math.max(...values.map(value =>
            lines(value, 10, false, cellWidth - 12)
              .reduce((sum, line) => sum + line.height, 0))) + 14;
        }

        function heading() {
          const titles: Record<string, string> = {
            subscription_entitlements: 'Subscription',
            mood_logs: 'Mood history',
            notification_inbox_events: 'Notification history',
            photoManifest: 'Uploaded photos',
            sharedCalendars: 'Shared calendars',
            scoring_timezone_history: 'Time zone history',
            optionalAnalyticsConsent: 'Analytics consent',
            billingAnalyticsChoice: 'Billing analytics preference',
          };
          compactText(titles[name] ?? readableLabels[name] ??
            exportFieldLabel(name), 14, 0, true);
          reportCells(Object.values(columns), true);
        }

        if (cursor + 110 > bottom - 24) {
          if (page >= 20) throw new Error('PDF section budget exceeded');
          doc.addPage();
        }

        heading();

        for (const row of section.rows) {
          const values = keys.map(key => {
            const value = reportValue(
              key, row[key] ?? 'Not recorded');
            return value.length > 160
              ? value.slice(0, 160) + '...'
              : value;
          });

          const height = rowHeight(values);
          if (used + height > sectionBudget) break;

          if (cursor + height + 35 > bottom - 24) {
            if (page >= 20) break;
            doc.addPage();
            heading();
            used += 70;
          }

          if (cursor + height + 35 > bottom - 24) break;

          reportCells(values);
          used += height;
          shown++;
        }

        compactText(
          'Showing ' + shown + ' of ' + section.total +
          ' saved records. Full details in your JSON copy.',
          9, 0, false
        );
        cursor += 8;
      }

      const details = Object.entries(profileDetails);
      if (details.length) {
        if (cursor + 100 > bottom - 24) {
          if (page >= 20) {
            throw new Error('PDF profile budget exceeded');
          }
          doc.addPage();
        }

        compactText('Parenting profile', 14, 0, true);
        reportCells(['Preference', 'Saved information'], true);

        for (const [field, value] of details) {
          const values = [
            profileFields[field],
            reportValue(field, value),
          ];
          const height = Math.max(...values.map(value =>
            lines(value, 10, false,
              (doc.page.width - 96) / 2 - 12)
              .reduce((sum, line) => sum + line.height, 0)
          )) + 14;

          if (cursor + height > bottom - 24) {
            if (page >= 20) {
              throw new Error('PDF profile budget exceeded');
            }
            doc.addPage();
            compactText('Parenting profile', 14, 0, true);
            reportCells(['Preference', 'Saved information'], true);
          }

          reportCells(values);
        }
      }
    }

    function flushCompactRow() {
      if (!compactRow) return;
      compactText(compactRow, 11, rowDepth, false);
      compactRow = '';
    }
    function compactScalar(label: string, printable: string, depth: number, continuation: boolean) {
      const field = (label ? label + ': ' : '') + (printable || '(Empty text)');
      if (continuation || /[\r\n]/.test(field) || field.length > 100) {
        flushCompactRow();
        compactText(field, 11, depth, false);
        return;
      }
      if (compactRow && (rowDepth !== depth || compactRow.length + field.length + 3 > 100)) flushCompactRow();
      rowDepth = depth;
      compactRow += (compactRow ? ' | ' : '') + field;
    }
    function text(value: string, size = 10, _indent = 0, continuation = false) {
      if (compact) {
        flushCompactRow();
        if (size > 10) compactContext = value.slice(0, 120);
        compactText(value || '(Empty text)', size >= 22 ? 25 : size > 10 ? (_indent <= 2 ? 14 : 11) : 11, _indent, size > 10);
        return;
      }
      if (size > 10) {
        context = value;
        pending.push(...lines(value, size >= 22 ? 28 : 18, true));
        return;
      }
      let remaining = [...pending.splice(0), ...lines(value, 12, false)];
      let continued = continuation;
      while (remaining.length) {
        const heading = continued ? lines(`${context} (continued)`, 14, true) : [];
        const total = [...heading, ...remaining].reduce((sum, line) => sum + line.height, 36);
        const firstBody = remaining.findIndex(line => !line.heading);
        const minimum = heading.reduce((sum, line) => sum + line.height, 36) +
          remaining.slice(0, Math.max(firstBody + 1, 1)).reduce((sum, line) => sum + line.height, 0);
        if (cursor > 48 && (!continued && total <= bottom - 48 && cursor + total > bottom || cursor + minimum > bottom)) doc.addPage();
        const available = bottom - cursor - 36;
        const selected = [...heading];
        let height = heading.reduce((sum, line) => sum + line.height, 0), count = 0;
        while (count < remaining.length && height + remaining[count].height <= available) {
          height += remaining[count].height; selected.push(remaining[count++]);
        }
        if (!count) throw new Error('Export field heading exceeds page capacity');
        doc.roundedRect(48, cursor, doc.page.width - 96, height + 36, 16).fill('#151515');
        let y = cursor + 18;
        for (const line of selected) {
          let x = 66;
          for (const run of line.runs) {
            doc.font(run.font).fontSize(line.size).fillColor(line.heading ? '#C8F55A' : '#FFFFFF')
              .text(run.text, x, y, { lineBreak: false });
            x += run.width;
          }
          y += line.height;
        }
        cursor += height + 48;
        remaining = remaining.slice(count);
        if (remaining.length) { doc.addPage(); continued = true; }
      }
    }
    if (tableReport) {
      compactText('Your Dad Health data', 25, 0, true);
      compactText('Captured on: ' + reportValue('date', generatedAt), 11, 0, false);
      compactText('Your saved health and activity information', 14, 0, true);
      compactText('This report is a summary. Your complete JSON copy contains all saved records, additional details and full-length entries.', 11, 0, false);
      compactText('These files contain personal information. Keep them somewhere safe.', 11, 0, false);
      cursor += 12;
    } else {
    text('Your Dad Health data', 22);
    text(`Captured on: ${generatedAt}`, 10);
    text('These files contain personal information. Keep them somewhere safe.');
    text('Photos are listed in the photo manifest, not attached. Unsynced device-only drafts are not included.');
    text('No saved value (null) differs from empty text, zero and an empty list. Unsupported symbols are shown as Unicode code points (U+...) and remain unchanged in the JSON copy.');
    if (compact) text('Technical analytics records and provider metadata are included in your complete JSON copy, not this readable PDF.');
    doc.moveDown();
    }
    const stack: Array<{ type: string; count: number; key: string }> = [];
    // Skip only known telemetry sections of the captured JSON. Stream through
    // their tokens without retaining field values or allocating PDF rows.
    // A similarly named field anywhere else (e.g. a journal) is not skipped.
    let skipped: { section: string; depth: number; started: boolean; array: boolean; count: number } | null = null;
    function finishSkipped() {
      const section = skipped!;
      skipped = null;
      if (section.section === 'optionalAnalytics' && section.array) {
        text('Analytics records', 13, 1);
        text(`${section.count.toLocaleString('en-GB')} saved analytics event records. Full details are in the JSON copy.`, 10, 2);
      }
    }
    let key = '', value = '', scalar = false, scalarWritten = false, scalarLabel = '';
    let reportField = '';
    function beginValue(isScalar = false) {
      if (tableReport) {
        reportField = key;
        if (stack.length === 2 && stack[1].key === 'sections') {
          reportSection = key;
        }
        key = '';
        return;
      }
      const parent = stack.at(-1);
      const label = parent?.type === 'array' ? `Item ${++parent.count}` : key ? (compact ? readableLabels[key] ?? exportFieldLabel(key) : exportFieldLabel(key)) : '';
      if (key && parent?.type === 'object') parent.count++;
      if (compact && isScalar) scalarLabel = label;
      else if (label) text(label, parent?.type === 'array' ? 11 : 13, stack.length - 1);
      key = '';
    }
    function nestedReportField(): string | undefined {
      if (stack.length <= 4) return undefined;

      const path = [
        ...stack.slice(4).map(item => item.key),
        reportField,
      ].filter(Boolean).join('.');

      if (reportSection === 'mind_plans' &&
          path === 'actions.title') {
        return 'action_summary';
      }

      if (reportSection === 'workouts' &&
          path === 'exercises.name') {
        return 'exercise_summary';
      }

      if (reportSection === 'meal_plans' &&
          /^plan\.meals\.[^.]+\.name$/.test(path)) {
        return 'meal_summary';
      }

      if (reportSection === 'weekly_report_snapshots') {
        const match = path.match(
          /^payload\.(?:report\.)?pillars\.(mind|body|bond)\.score\.value$/
        );
        if (match) return match[1] + '_score';
      }

      return undefined;
    }

    function scalarText(printable: string, continuation = false) {
      if (tableReport) {
        const nestedField = nestedReportField();
        if (nestedField) {
          const previous = reportRow[nestedField] ?? '';
          const separator = previous && !continuation
            ? '; ' : '';
          reportRow[nestedField] =
            (previous + separator + printable).slice(0, 241);
        }

        if (reportSection === 'user_profile') {
          const field = stack.length === 4
            ? reportField
            : stack.length === 5 && stack[4].type === 'array'
              ? stack[4].key
              : '';
          if (Object.prototype.hasOwnProperty.call(
              profileFields, field)) {
            const previous = profileDetails[field] ?? '';
            const separator = previous && !continuation
              ? ', ' : '';
            profileDetails[field] =
              (previous + separator + printable).slice(0, 241);
          }
        }
        if (stack.length === 4 &&
            Object.prototype.hasOwnProperty.call(
              reportColumns[reportSection] ?? {}, reportField)) {
          const previous = continuation ? reportRow[reportField] ?? '' : '';
          reportRow[reportField] = (previous + printable).slice(0, 241);
        }
        return;
      }
      if (compact) compactScalar(continuation ? '' : scalarLabel, printable, stack.length, continuation);
      else text(printable, 10, stack.length, continuation);
    }
    function flush(final: boolean) {
      if (final || value.length >= 2048) {
        // Keep a high surrogate together with its low surrogate across chunks.
        const keep = !final && /[\uD800-\uDBFF]$/.test(value) ? value.slice(-1) : '';
        const printable = keep ? value.slice(0, -1) : value;
        if (printable || final && !scalarWritten) { scalarText(printable, scalarWritten); scalarWritten = true; }
        value = keep;
      }
    }
    for await (const token of tokens) {
      checkBudget();
      if (outputError) throw outputError;
      if (compact && !tableReport && !skipped && token.name === 'keyValue' &&
          stack.length === 2 && stack[0].type === 'object' &&
          stack[1].type === 'object' && stack[1].key === 'sections' &&
          jsonOnlySections.has(token.value)) {
        flushCompactRow();
        stack[1].count++;
        skipped = { section: token.value, depth: 0, started: false, array: false, count: 0 };
        key = '';
        continue;
      }
      if (skipped) {
        const containerStart = token.name === 'startObject' || token.name === 'startArray';
        const containerEnd = token.name === 'endObject' || token.name === 'endArray';
        const scalarStart = token.name === 'startString' || token.name === 'startNumber';
        const scalarEnd = token.name === 'endString' || token.name === 'endNumber';
        const primitive = ['nullValue', 'trueValue', 'falseValue'].includes(token.name);
        if (!skipped.started) {
          skipped.started = true;
          skipped.array = token.name === 'startArray';
          if (containerStart) skipped.depth = 1;
          else if (primitive) finishSkipped();
          else if (!scalarStart) throw new Error('Invalid analytics section');
        } else if (skipped.depth > 0) {
          if (skipped.array && skipped.depth === 1 && (containerStart || scalarStart || primitive)) skipped.count++;
          if (containerStart) skipped.depth++;
          else if (containerEnd && --skipped.depth === 0) finishSkipped();
        } else if (scalarEnd) finishSkipped();
        continue;
      }
      switch (token.name) {
        case 'keyValue': key = token.value; break;
        case 'startObject': case 'startArray': {
          const containerKey = key;
          beginValue(); stack.push({ type: token.name === 'startArray' ? 'array' : 'object', count: 0, key: containerKey }); break;
        }
        case 'endObject': case 'endArray': {
          if (tableReport) {
            if (stack.length === 4 &&
                stack[2].type === 'array' &&
                stack[3].type === 'object') reportRecord();
            stack.pop();
            break;
          }
          if (compact) flushCompactRow();
          const item = stack.pop();
          if (item?.count === 0) text(item.type === 'array' ? 'No saved items (empty list)' : 'No saved fields (empty object)', 10, stack.length);
          doc.moveDown(0.25); break;
        }
        case 'startString': case 'startNumber': beginValue(true); value = ''; scalar = true; scalarWritten = false; break;
        case 'stringChunk': case 'numberChunk': value += token.value; flush(false); break;
        case 'endString': case 'endNumber': flush(true); scalar = false; break;
        case 'nullValue': beginValue(true); scalarText('No saved value (null)'); break;
        case 'trueValue': case 'falseValue': beginValue(true); scalarText(token.name === 'trueValue' ? 'True' : 'False'); break;
      }
      // Respect downstream disk backpressure, including highly compressible
      // or very long fields. There is no record/page truncation or export cap.
      while (doc.readableLength > 65536 && !doc.destroyed) { checkBudget(); await yieldTurn(); }
    }
    if (compact && !tableReport) flushCompactRow();
    await parsing;
    checkBudget();
    if (scalar || stack.length || skipped) throw new Error('Incomplete capture');
    if (tableReport) renderReportSections();
    doc.end(); await writing;
    checkBudget();
    if (outputError) throw outputError;
    return { path, bytes: (await stat(path)).size, pages: page, dispose };
  } catch (error) {
    input.destroy(); tokens.destroy(); doc.destroy(); output.destroy();
    await writing; await dispose(); throw error;
  } finally { signal?.removeEventListener('abort', abort); }
}
