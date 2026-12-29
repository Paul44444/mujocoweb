// The small part of Markdown that the assistant writes, built as DOM nodes (never as HTML text).

const INLINE = /(`[^`\n]+`)|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)]+[^\s<>).,;:!?])/g;

function inline(target: HTMLElement, text: string): void {
    let from = 0;
    for (const match of text.matchAll(INLINE)) {
        target.append(text.slice(from, match.index));
        from = match.index + match[0].length;
        if (match[1]) target.append(node("code", match[1].slice(1, -1)));
        else if (match[2]) { const strong = document.createElement("b"); inline(strong, match[2]); target.append(strong); }
        else {
            const link = node("a", match[3] ?? match[5]);
            link.href = match[4] ?? match[5];
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            target.append(link);
        }
    }
    target.append(text.slice(from));
}
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = ""): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
}

export function markdown(source: string): HTMLElement {
    const root = node("div");
    root.className = "md";
    const lines = source.replace(/\r/g, "").split("\n");
    let paragraph: string[] = [];
    const lists: { indent: number; list: HTMLElement }[] = [];
    const flush = (): void => {
        if (!paragraph.length) return;
        const element = node("p");
        inline(element, paragraph.join("\n"));
        root.append(element);
        paragraph = [];
    };
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const fence = /^\s*```/.test(line);
        const item = /^(\s*)(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
        if (!item && line.trim() && !/^\s{2,}/.test(line)) lists.length = 0;
        if (fence) {
            flush();
            const code: string[] = [];
            while (++index < lines.length && !/^\s*```/.test(lines[index])) code.push(lines[index]);
            root.append(node("pre", code.join("\n")));
        } else if (item) {
            flush();
            const indent = item[1].length;
            while (lists.length && indent < lists[lists.length - 1].indent) lists.pop();
            if (!lists.length || indent > lists[lists.length - 1].indent) {
                const list = node(item[2] ? "ol" : "ul");
                if (item[2]) (list as HTMLOListElement).start = Number(item[2]);
                (lists[lists.length - 1]?.list.lastElementChild ?? root).append(list);
                lists.push({ indent, list });
            }
            const entry = node("li");
            inline(entry, item[3]);
            lists[lists.length - 1].list.append(entry);
        } else if (/^#{1,6}\s/.test(line)) {
            flush();
            const heading = node("h4");
            inline(heading, line.replace(/^#+\s+/, ""));
            root.append(heading);
        } else if (/^\s*\|.*\|\s*$/.test(line)) {
            flush();
            const table = node("table");
            for (; index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index]); index++) {
                if (/^[\s|:-]+$/.test(lines[index])) continue;
                const row = node("tr");
                for (const cell of lines[index].trim().slice(1, -1).split("|")) {
                    const box = node(table.childElementCount ? "td" : "th");
                    inline(box, cell.trim());
                    row.append(box);
                }
                table.append(row);
            }
            index--;
            const scroll = node("div");
            scroll.className = "md-table";
            scroll.append(table);
            root.append(scroll);
        } else if (!line.trim()) flush();
        else if (lists.length) {
            const entry = lists[lists.length - 1].list.lastElementChild as HTMLElement;
            entry.append(" ");
            inline(entry, line.trim());
        } else paragraph.push(line);
    }
    flush();
    return root;
}
