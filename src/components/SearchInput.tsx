import { useImperativeHandle, useLayoutEffect, useRef, type ComponentPropsWithRef } from "react";
import { attachSearchHistory } from "../utils/searchHistory";

type SearchInputProps = ComponentPropsWithRef<"input"> & { historyKey: string };

export default function SearchInput({ historyKey, ref, ...props }: SearchInputProps) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!, []);
  useLayoutEffect(() => attachSearchHistory(input.current!, historyKey), [historyKey]);

  return <input {...props} ref={input} />;
}
