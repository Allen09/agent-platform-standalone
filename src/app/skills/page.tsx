'use client';

import { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import {
  Plus,
  Search,
  Sparkles,
  Clock,
  Tag,
  Folder,
  Filter,
  ChevronRight,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from '@/components/ui/pagination';
import { toast } from 'sonner';
import { apiGet } from '@/lib/api';
import type { Skill } from '@/lib/types';

const categories = [
  { id: 'all', name: '全部分类' },
  { id: 'development', name: '开发' },
  { id: 'data', name: '数据' },
  { id: 'business', name: '业务' },
  { id: 'language', name: '语言' },
  { id: 'marketing', name: '营销' },
];

const categoryColors: Record<string, string> = {
  development: 'bg-blue-500/10 text-blue-400',
  data: 'bg-violet-500/10 text-violet-400',
  business: 'bg-emerald-500/10 text-emerald-400',
  language: 'bg-amber-500/10 text-amber-400',
  marketing: 'bg-pink-500/10 text-pink-400',
};

export default function SkillsPage() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(20);
  const [keyword, setKeyword] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  const fetchSkills = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<{ list: Skill[]; total: number; page: number; page_size: number }>(
        '/skills',
        {
          page,
          page_size: pageSize,
          keyword,
          category: categoryFilter === 'all' ? undefined : categoryFilter,
          status: statusFilter === 'all' ? undefined : statusFilter,
        }
      );
      if (res.code === 0) {
        setSkills(res.data.list);
        setTotal(res.data.total);
      }
    } catch {
      toast.error('加载技能列表失败');
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, keyword, categoryFilter, statusFilter]);

  useEffect(() => {
    fetchSkills();
  }, [fetchSkills]);

  const totalPages = Math.ceil(total / pageSize);

  return (
    <div className="space-y-6">
      {/* 顶部操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="relative w-72">
            <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="搜索技能名称/描述..."
              className="pl-9"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
            />
          </div>
          <Select value={categoryFilter} onValueChange={setCategoryFilter}>
            <SelectTrigger className="w-36">
              <SelectValue placeholder="分类" />
            </SelectTrigger>
            <SelectContent>
              {categories.map((c) => (
                <SelectItem key={c.id} value={c.id}>
                  {c.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-32">
              <SelectValue placeholder="状态" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部状态</SelectItem>
              <SelectItem value="draft">草稿</SelectItem>
              <SelectItem value="published">已发布</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="outline" size="sm">
            <Filter className="h-4 w-4 mr-2" />
            高级筛选
          </Button>
        </div>
        <Button onClick={() => (window.location.href = '/skills/new')}>
          <Plus className="h-4 w-4 mr-2" />
          新建技能
        </Button>
      </div>

      {/* 技能卡片列表 */}
      {loading ? (
        <div className="text-center py-20 text-muted-foreground">加载中...</div>
      ) : skills.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="py-16 text-center">
            <Sparkles className="h-12 w-12 mx-auto mb-4 text-muted-foreground/50" />
            <p className="text-muted-foreground mb-4">暂无技能，点击上方按钮创建第一个技能</p>
            <Button onClick={() => (window.location.href = '/skills/new')}>
              <Plus className="h-4 w-4 mr-2" />
              新建技能
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {skills.map((skill) => (
            <Link
              key={skill.id}
              href={`/skills/${skill.id}`}
              className="group"
            >
              <Card className="h-full border hover:border-blue-500/50 transition-all duration-200 hover:shadow-lg hover:shadow-blue-500/5">
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-2">
                      <div className={`p-1.5 rounded-md ${categoryColors[skill.category] || 'bg-muted'}`}>
                        <Folder className="h-4 w-4" />
                      </div>
                      <div>
                        <CardTitle className="text-base font-mono group-hover:text-blue-400 transition-colors">
                          {skill.name}
                        </CardTitle>
                        <CardDescription className="text-xs">
                          v{skill.version}
                        </CardDescription>
                      </div>
                    </div>
                    <Badge
                      variant={skill.status === 'published' ? 'default' : 'secondary'}
                      className={
                        skill.status === 'published'
                          ? 'bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/20'
                          : 'bg-amber-500/20 text-amber-400 hover:bg-amber-500/20'
                      }
                    >
                      {skill.status === 'published' ? '已发布' : '草稿'}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <p className="text-sm text-muted-foreground line-clamp-2 min-h-[40px]">
                    {skill.description}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {skill.tags.slice(0, 4).map((tag) => (
                      <Badge
                        key={tag}
                        variant="outline"
                        className="gap-1 text-xs h-5 px-1.5"
                      >
                        <Tag className="h-3 w-3" />
                        {tag}
                      </Badge>
                    ))}
                    {skill.tags.length > 4 && (
                      <Badge variant="outline" className="text-xs h-5 px-1.5">
                        +{skill.tags.length - 4}
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center justify-between text-xs text-muted-foreground pt-2 border-t">
                    <span>作者: {skill.author}</span>
                    <span className="flex items-center gap-1">
                      <Clock className="h-3 w-3" />
                      {formatDate(skill.last_modified)}
                    </span>
                  </div>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}

      {/* 分页 */}
      {totalPages > 1 && (
        <Pagination>
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  if (page > 1) setPage(page - 1);
                }}
                className={page === 1 ? 'pointer-events-none opacity-50' : ''}
              />
            </PaginationItem>
            {Array.from({ length: Math.min(totalPages, 5) }, (_, i) => {
              const p = i + 1;
              return (
                <PaginationItem key={p}>
                  <PaginationLink
                    href="#"
                    isActive={page === p}
                    onClick={(e) => {
                      e.preventDefault();
                      setPage(p);
                    }}
                  >
                    {p}
                  </PaginationLink>
                </PaginationItem>
              );
            })}
            <PaginationItem>
              <PaginationNext
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  if (page < totalPages) setPage(page + 1);
                }}
                className={page === totalPages ? 'pointer-events-none opacity-50' : ''}
              />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      )}
    </div>
  );
}

function formatDate(dateStr: string) {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays < 7) return `${diffDays} 天前`;
  return date.toLocaleDateString('zh-CN');
}
