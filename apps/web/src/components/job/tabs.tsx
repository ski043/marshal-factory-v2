"use client";

import { FileDiffIcon, FolderTreeIcon, HistoryIcon, ListIcon, type LucideIcon, TerminalIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DiffTab } from "./diff";
import { FilesTab } from "./files";
import { JOB_TABS, type JobTab, jobTabOf } from "./job-tab";
import type { PrLink } from "./lens-view";

const TAB: Record<JobTab, { label: string; icon: LucideIcon }> = {
  timeline: { label: "Timeline", icon: ListIcon },
  diff: { label: "Diff", icon: FileDiffIcon },
  files: { label: "Files", icon: FolderTreeIcon },
  command: { label: "Command", icon: TerminalIcon },
  activity: { label: "Activity", icon: HistoryIcon },
};

interface JobTabsProps {
  job: string;
  pr: PrLink | null;
  tab: JobTab;
  onTab: (tab: JobTab) => void;
  timeline: ReactNode;
  command: ReactNode;
  activity: ReactNode;
}

export function JobTabs({ job, pr, tab, onTab, timeline, command, activity }: JobTabsProps) {
  return (
    <Tabs value={tab} onValueChange={(value) => onTab(jobTabOf(value))} className="gap-6">
      <TabsList variant="line" className="w-full justify-start border-b pb-1">
        {JOB_TABS.map((value) => {
          const { label, icon: Icon } = TAB[value];
          return (
            <TabsTrigger key={value} value={value} className="flex-none px-2.5">
              <Icon aria-hidden />
              <span className="sr-only sm:not-sr-only">{label}</span>
            </TabsTrigger>
          );
        })}
      </TabsList>
      <TabsContent value="timeline" keepMounted className="flex flex-col gap-8">
        {timeline}
      </TabsContent>
      <TabsContent value="diff">
        {tab === "diff" ? <DiffTab job={job} pr={pr} /> : null}
      </TabsContent>
      <TabsContent value="files">
        {tab === "files" ? <FilesTab job={job} /> : null}
      </TabsContent>
      <TabsContent value="command" keepMounted>
        {command}
      </TabsContent>
      <TabsContent value="activity">{activity}</TabsContent>
    </Tabs>
  );
}
