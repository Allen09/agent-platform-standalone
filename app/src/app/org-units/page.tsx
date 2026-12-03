"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Building2, ChevronRight, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";

interface OrgUnit {
  id: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  path: string | null;
  manager_user_id: string | null;
  created_at: string;
}

interface OrgNode extends OrgUnit {
  children: OrgNode[];
}

const ROOT_VALUE = "__root__";

function buildTree(units: OrgUnit[]): OrgNode[] {
  const nodes = new Map<string, OrgNode>();
  for (const unit of units) nodes.set(unit.id, { ...unit, children: [] });
  const roots: OrgNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parent_id ? nodes.get(node.parent_id) : null;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (list: OrgNode[]) => {
    list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    for (const item of list) sortNodes(item.children);
  };
  sortNodes(roots);
  return roots;
}

async function readJson(response: Response): Promise<{ code: number; msg?: string; data?: unknown }> {
  return (await response.json()) as { code: number; msg?: string; data?: unknown };
}

export default function OrgUnitsPage() {
  const [units, setUnits] = useState<OrgUnit[]>([]);
  const [loading, setLoading] = useState(true);

  const [createParent, setCreateParent] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({ name: "", description: "" });

  const [editing, setEditing] = useState<OrgUnit | null>(null);
  const [editForm, setEditForm] = useState({ name: "", description: "", parent_id: ROOT_VALUE });
  const [deleteTarget, setDeleteTarget] = useState<OrgUnit | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadUnits = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/v1/teams");
      const payload = await readJson(response);
      if (payload.code === 0) {
        setUnits((payload.data as OrgUnit[]) ?? []);
      } else {
        toast.error(payload.msg || "加载组织失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUnits();
  }, [loadUnits]);

  const tree = useMemo(() => buildTree(units), [units]);
  const unitOptions = useMemo(
    () => [...units].sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
    [units],
  );

  const openCreate = (parentId: string | null) => {
    setCreateParent(parentId);
    setCreateForm({ name: "", description: "" });
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    if (!createForm.name.trim()) {
      toast.error("组织名称不能为空");
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetch("/api/v1/teams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: createForm.name.trim(),
          description: createForm.description.trim() || null,
          parent_id: createParent,
        }),
      });
      const payload = await readJson(response);
      if (payload.code === 0) {
        toast.success(createParent ? "子组织已挂载" : "根组织已创建");
        setCreateOpen(false);
        await loadUnits();
      } else {
        toast.error(payload.msg || "创建失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const openEdit = (unit: OrgUnit) => {
    setEditing(unit);
    setEditForm({
      name: unit.name,
      description: unit.description ?? "",
      parent_id: unit.parent_id ?? ROOT_VALUE,
    });
  };

  const submitEdit = async () => {
    if (!editing) return;
    if (!editForm.name.trim()) {
      toast.error("组织名称不能为空");
      return;
    }
    setSubmitting(true);
    try {
      const parentId = editForm.parent_id === ROOT_VALUE ? null : editForm.parent_id;
      const response = await fetch(`/api/v1/teams/${editing.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editForm.name.trim(),
          description: editForm.description.trim() || null,
          parent_id: parentId,
        }),
      });
      const payload = await readJson(response);
      if (payload.code === 0) {
        toast.success("组织已更新");
        setEditing(null);
        await loadUnits();
      } else {
        toast.error(payload.msg || "更新失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const submitDelete = async () => {
    if (!deleteTarget) return;
    try {
      const response = await fetch(`/api/v1/teams/${deleteTarget.id}`, { method: "DELETE" });
      const payload = await readJson(response);
      if (payload.code === 0) {
        toast.success("组织已删除");
        setDeleteTarget(null);
        await loadUnits();
      } else {
        toast.error(payload.msg || "删除失败");
      }
    } catch {
      toast.error("网络错误");
    }
  };

  const renderNode = (node: OrgNode, depth: number) => (
    <div key={node.id} className="space-y-2">
      <div
        className="flex items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2"
        style={{ marginLeft: depth * 20 }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
          <Building2 className="h-4 w-4 shrink-0 text-blue-500" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium">{node.name}</span>
              <Badge variant="secondary" className="text-[10px]">
                {node.children.length} 个子组织
              </Badge>
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {node.description || node.path || node.id}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => openCreate(node.id)}>
            <Plus className="mr-1 h-3.5 w-3.5" />
            子组织
          </Button>
          <Button size="sm" variant="ghost" onClick={() => openEdit(node)}>
            <Pencil className="h-3.5 w-3.5" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(node)}>
            <Trash2 className="h-3.5 w-3.5 text-red-500" />
          </Button>
        </div>
      </div>
      {node.children.map((child) => renderNode(child, depth + 1))}
    </div>
  );

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">组织架构</h1>
          <p className="text-sm text-muted-foreground">
            父子层级组织；上级组织默认可见下级数据，平级与上级不可见。
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => void loadUnits()} disabled={loading}>
            <RefreshCw className="mr-2 h-4 w-4" />
            刷新
          </Button>
          <Button onClick={() => openCreate(null)}>
            <Plus className="mr-2 h-4 w-4" />
            新建根组织
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">组织树</CardTitle>
          <CardDescription>
            在任意节点上点击「子组织」即可挂载下级；移动节点时会拒绝形成环。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {loading ? (
            <p className="text-sm text-muted-foreground">加载中…</p>
          ) : tree.length === 0 ? (
            <p className="text-sm text-muted-foreground">暂无组织，请先新建根组织。</p>
          ) : (
            tree.map((node) => renderNode(node, 0))
          )}
        </CardContent>
      </Card>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{createParent ? "挂载子组织" : "新建根组织"}</DialogTitle>
            <DialogDescription>
              {createParent
                ? `上级组织：${units.find((unit) => unit.id === createParent)?.name ?? createParent}`
                : "根组织无上级，默认可见整棵子树。"}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="org-name">组织名称</Label>
              <Input
                id="org-name"
                value={createForm.name}
                onChange={(event) => setCreateForm((prev) => ({ ...prev, name: event.target.value }))}
                placeholder="例如：华东区/财务部"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="org-desc">描述</Label>
              <Textarea
                id="org-desc"
                value={createForm.description}
                onChange={(event) =>
                  setCreateForm((prev) => ({ ...prev, description: event.target.value }))
                }
                placeholder="可选"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button onClick={() => void submitCreate()} disabled={submitting}>
              创建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑组织</DialogTitle>
            <DialogDescription>可改名或移动到其他上级（不能移动到自身或后代）。</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="edit-org-name">组织名称</Label>
              <Input
                id="edit-org-name"
                value={editForm.name}
                onChange={(event) => setEditForm((prev) => ({ ...prev, name: event.target.value }))}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-org-desc">描述</Label>
              <Textarea
                id="edit-org-desc"
                value={editForm.description}
                onChange={(event) =>
                  setEditForm((prev) => ({ ...prev, description: event.target.value }))
                }
              />
            </div>
            <div className="space-y-2">
              <Label>上级组织</Label>
              <Select
                value={editForm.parent_id}
                onValueChange={(value) => setEditForm((prev) => ({ ...prev, parent_id: value }))}
              >
                <SelectTrigger>
                  <SelectValue placeholder="选择上级组织" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ROOT_VALUE}>无（根组织）</SelectItem>
                  {unitOptions
                    .filter((unit) => unit.id !== editing?.id)
                    .map((unit) => (
                      <SelectItem key={unit.id} value={unit.id}>
                        {unit.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              取消
            </Button>
            <Button onClick={() => void submitEdit()} disabled={submitting}>
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除组织</DialogTitle>
            <DialogDescription>
              确认删除「{deleteTarget?.name}」？存在子组织时会被拒绝。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" onClick={() => void submitDelete()}>
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
