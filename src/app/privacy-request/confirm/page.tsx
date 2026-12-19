import PrivacyRequestConfirmation from '@/components/privacyrequest/PrivacyRequestConfirmation';
import PrivacyExportDownload from '@/components/privacyrequest/PrivacyExportDownload';
import { isId } from '@/lib/privacy/auth';
export const metadata = { title: 'Your data | Dad Health', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };
export default async function PrivacyConfirmationPage({ searchParams }: {
  searchParams: Promise<{ download?: string | string[]; format?: string | string[]; signin?: string; unavailable?: string }>
}) {
  const query = await searchParams;
  if (query.download === undefined) return <PrivacyRequestConfirmation />;
  if (!isId(query.download) || (query.format !== undefined && query.format !== 'pdf' && query.format !== 'json')) {
    return <main className="mx-auto max-w-md px-6 py-12"><h1 className="text-2xl font-bold">Download unavailable</h1><p>This download link is invalid.</p></main>;
  }
  return <PrivacyExportDownload id={query.download} format={query.format ?? 'pdf'}
    autoStart={query.signin !== '1' && query.unavailable !== '1'} unavailable={query.unavailable === '1'} />;
}
