/**
 * /security/station/enroll — 席の端末で、管理者が出した登録コードを入れる。
 * サインインは要らない。通ると、この端末に席の鍵が置かれ、管制の画面へ移る。
 */
import { EnrollForm } from './EnrollForm'

export const dynamic = 'force-dynamic'
export const metadata = { title: '警備システム 席の登録' }

export default function GuardStationEnrollPage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-ge-paper px-4 dark:bg-gedbg">
      <div className="w-full max-w-md rounded-[10px] border border-ge-line bg-white p-6 dark:border-gedline dark:bg-gedbg2">
        <p className="font-ge-mono text-xs tracking-wide text-ge-ink-3 dark:text-gedink2">G・VMS-Cloud 警備システム</p>
        <h1 className="mt-2 text-xl font-bold text-ge-ink dark:text-gedink">席の登録</h1>
        <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">
          管理者が出した登録コード（10 字）を入れてください。コードは 15 分・1 回かぎりです。
        </p>
        <EnrollForm />
      </div>
    </main>
  )
}
