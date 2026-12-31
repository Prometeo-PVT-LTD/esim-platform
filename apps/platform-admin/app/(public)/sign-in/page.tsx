import { SignInFlow } from "../../../components/sign-in/SignInFlow";

interface Props {
  readonly searchParams: Promise<{ ended?: string }>;
}

export default async function SignInPage({ searchParams }: Props) {
  const { ended } = await searchParams;
  return <SignInFlow ended={ended === "1"} />;
}
