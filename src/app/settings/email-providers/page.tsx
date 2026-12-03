import { EmailProviders } from "@/components/v2/EmailProviders";
import { ProviderPage } from "@/components/v2/ProviderPages";

export const metadata = { title: "Email providers" };

export default function Page() {
  return (
    <ProviderPage title="Email providers" description="Manage Emailit credentials and sender defaults for this organization." keys={["emailit"]}>
      {([status]) => <EmailProviders status={status} />}
    </ProviderPage>
  );
}
