"""Extract structural facts and safe edit ranges without running a page."""

from bisect import bisect_left
from collections import Counter
from html.parser import HTMLParser
import json
import re
import sys
from urllib.parse import unquote


VOID_TAGS = frozenset("area base br col embed hr img input link meta param source track wbr".split())
CONTROL_TAGS = frozenset("a button input select summary textarea".split())
CONTROL_ROLES = frozenset("button checkbox combobox link menuitem radio slider switch tab textbox".split())
SECTIONS = frozenset(("section", "article", "div"))
HEAD_CONTENT = frozenset("base basefont bgsound link meta noframes noscript script style template title".split())
OVERLAY_ID = "project-builder-variant-overlay"
OWNED_LAYOUT = {"layout": {"div"}, "panel": {"div", "article"}, "primary": {"div"}, "secondary": {"aside"}}
DOM_LIMIT = 1024
DOM_IGNORED = frozenset("head script style title meta link base".split())
DOM_LABEL_TAGS = frozenset("h1 h2 h3 h4 h5 h6 button a label legend summary caption".split())
DOM_REF_ATTRS = ("for", "aria-labelledby", "aria-describedby", "aria-controls", "aria-owns", "aria-details",
                 "aria-activedescendant", "aria-errormessage", "aria-flowto", "form", "list", "headers",
                 "popovertarget", "commandfor")
DOM_MEDIA_TAGS = frozenset("img svg picture audio video iframe object embed".split())
DOM_CONTAINER_TAGS = frozenset("article aside details dialog fieldset footer form header main nav ol section table ul".split())
DOM_INPUT_TYPES = frozenset(("button", "checkbox", "color", "date", "datetime-local", "email", "file", "hidden",
                            "image", "month", "number", "password", "radio", "range", "reset", "search",
                            "submit", "tel", "text", "time", "url", "week"))
DOM_TOKEN = re.compile(r"[-\w:]{1,80}")
DOM_ATTRIBUTE = re.compile(r"[a-z][a-z0-9_-]{0,63}")
DOM_OPAQUE = re.compile(r"(?:(?i:[a-f0-9]{24,}|(?:gh[pousr]_|github_pat_|AIza|(?:pk|sk)[_-](?:live|test|proj)[_-])\w+)|"
                        r"\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?=[A-Za-z0-9_-]{24,}\b)(?=[\w-]*\d)"
                        r"(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]+)")
DOM_AUTOCLOSE = {
    "li": ({"li"}, {"ul", "ol", "menu"}),
    "dt": ({"dt", "dd"}, {"dl"}),
    "dd": ({"dt", "dd"}, {"dl"}),
    "option": ({"option"}, {"select", "datalist", "optgroup"}),
    "optgroup": ({"optgroup"}, {"select"}),
    "tr": ({"tr"}, {"table", "tbody", "thead", "tfoot"}),
    "td": ({"td", "th"}, {"tr", "table"}),
    "th": ({"td", "th"}, {"tr", "table"}),
}


def safe_dom_token(value):
    return value if value and DOM_TOKEN.fullmatch(value) and not DOM_OPAQUE.search(value) else None


def safe_dom_label(value):
    label = " ".join(value.split()) if value else ""
    if (label and len(label) <= 64 and len(label.split()) <= 9 and
            re.fullmatch(r"[-\w .,!?'’()+&–—]+", label) and not DOM_OPAQUE.search(label)):
        return label
    return None


class DomTree:
    """Collect authored elements in order, with Builder layout wrappers made transparent."""

    def __init__(self):
        self.nodes = []
        self.stack = []
        self.counts = Counter()
        self.label_parts = {}
        self.truncated = False

    def end(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break

    def close_optional(self, tag):
        rule = DOM_AUTOCLOSE.get(tag)
        if rule is None:
            return
        closing, boundary = rule
        for index in range(len(self.stack) - 1, -1, -1):
            current = self.stack[index][0]
            if current in boundary:
                break
            if current in closing:
                del self.stack[index:]
                break

    def start(self, tag, attrs, owned, line, start):
        self.close_optional(tag)
        ignored = tag in DOM_IGNORED or bool(self.stack and self.stack[-1][2])
        key = None
        if not (owned or ignored):
            if len(self.nodes) < DOM_LIMIT:
                parent = next((entry[1] for entry in reversed(self.stack) if entry[1] is not None), None)
                key = len(self.nodes)
                node = {"key": key, "parent": parent, "order": self.counts[parent], "tag": tag,
                        "line": line, "start": start}
                self.counts[parent] += 1
                self.add_attributes(node, tag, attrs)
                self.nodes.append(node)
            else:
                self.truncated = True
        if tag not in VOID_TAGS:
            self.stack.append((tag, key, ignored))
        return key

    def add_attributes(self, node, tag, attrs):
        roles = (attrs.get("role") or "").split(maxsplit=1)
        for attr, value in (("id", attrs.get("id")), ("role", roles[0] if roles else None)):
            token = safe_dom_token(value)
            if token:
                node[attr] = token
        class_names = list(dict.fromkeys(filter(None, map(safe_dom_token, (attrs.get("class") or "").split()))))
        if class_names:
            node["classes"] = class_names[:12]
        names = [name for name in attrs if DOM_ATTRIBUTE.fullmatch(name)]
        if names:
            node["attributes"] = names[:24]

        input_type = (attrs.get("type") or "").strip().lower()
        if tag in ("input", "button") and input_type in DOM_INPUT_TYPES:
            node["inputType"] = input_type
        flags = []
        if tag in CONTROL_TAGS or node.get("role") in CONTROL_ROLES or "contenteditable" in attrs:
            flags.append("control")
        if tag == "canvas":
            flags.append("canvas")
        if tag in DOM_MEDIA_TAGS:
            flags.append("media")
        if tag in DOM_CONTAINER_TAGS:
            flags.append("container")
        if tag == "template":
            flags.append("template")
        if "hidden" in attrs or attrs.get("aria-hidden") == "true" or input_type == "hidden":
            flags.append("hidden")
        if "disabled" in attrs or attrs.get("aria-disabled") == "true":
            flags.append("disabled")
        if flags:
            node["flags"] = flags

        refs = []
        for attr in DOM_REF_ATTRS:
            for target in (attrs.get(attr) or "").split():
                if safe_dom_token(target):
                    refs.append({"attribute": attr, "target": target})
        href = attrs.get("href") or ""
        if href.startswith("#") and safe_dom_token(unquote(href[1:])):
            refs.append({"attribute": "href", "target": unquote(href[1:])})
        if refs:
            node["refs"] = refs[:12]
        label = safe_dom_label(attrs.get("aria-label"))
        if label:
            node["label"] = label

    def data(self, text):
        if not self.stack:
            return
        tag, key, _ = self.stack[-1]
        if key is not None and tag in DOM_LABEL_TAGS and "label" not in self.nodes[key]:
            parts = self.label_parts.get(key, "")
            if len(parts) <= 64:
                self.label_parts[key] = (parts + text)[:65]

    def finish(self):
        for key, text in self.label_parts.items():
            label = safe_dom_label(text) if len(text) <= 64 else None
            if label:
                self.nodes[key]["label"] = label


class Inventory(HTMLParser):
    def __init__(self, source, include_dom):
        super().__init__()
        self.source = source
        self.line_starts = [0]
        self.astral = []
        for index, char in enumerate(source):
            if char == "\n":
                self.line_starts.append(index + 1)
            elif ord(char) > 0xFFFF:
                self.astral.append(index)
        self.stack = []
        self.can_open_head = True
        self.head_end = None
        self.owned_style = None
        self.main_sections = 0
        self.main_blocks = []
        self.owned_layout_tags = []
        self.tags = Counter()
        self.controls = []
        self.script = None
        self.scripts = []
        self.dom = DomTree() if include_dom else None

    def position(self):
        line, column = self.getpos()
        return self.line_starts[line - 1] + column

    def utf16(self, index):
        return index + bisect_left(self.astral, index)

    def handle_starttag(self, tag, attrs):
        attributes = dict(reversed(attrs))
        parent = self.stack[-1][0] if self.stack else None
        is_head = tag == "head" and self.can_open_head and parent in (None, "html")
        if (parent in (None, "html") and tag not in ("html", "head")) or is_head:
            self.can_open_head = False
        if parent == "head" and self.stack[-1][2] and tag not in HEAD_CONTENT:
            raise ValueError("Move page content after </head> before exploring designs.")
        if parent == "main" and tag in SECTIONS:
            self.main_sections += 1
        self.tags[tag] += 1
        if len(self.controls) < 35 and (tag in CONTROL_TAGS or attributes.get("role") in CONTROL_ROLES):
            control = {"tag": tag}
            for key in ("id", "type", "role", "aria-label"):
                value = attributes.get(key)
                if value:
                    control[key] = value[:100]
            self.controls.append(control)
        is_overlay = tag == "style" and attributes.get("id") == OVERLAY_ID
        style = is_overlay and parent == "head"
        main_start = self.stack[-1][1] if parent == "main" and tag in SECTIONS else None
        marker = attributes.get("data-project-builder-owned")
        owned = tag in OWNED_LAYOUT.get(marker, ()) and any(item[0] == "main" for item in self.stack)
        if self.dom is not None:
            self.dom.start(tag, attributes, owned, self.getpos()[0], self.utf16(self.position()))
        if tag == "script" and "src" not in attributes:
            script_type = (attributes.get("type") or "").split(";", 1)[0].strip().lower()
            if script_type in ("", "module", "text/javascript", "application/javascript", "text/ecmascript"):
                self.script = []
        if tag not in VOID_TAGS:
            start = self.position()
            self.stack.append((tag, start, is_head, style, main_start, owned, start + len(self.get_starttag_text())))

    def handle_startendtag(self, tag, attrs):
        if tag in ("script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes"):
            self.handle_starttag(tag, attrs)
            self.set_cdata_mode(tag)
        else:
            self.handle_starttag(tag, attrs)
            if tag not in VOID_TAGS:
                self.stack.pop()
                if self.dom is not None:
                    self.dom.end(tag)

    def handle_data(self, text):
        if self.dom is not None:
            self.dom.data(text)
        if self.script is not None:
            self.script.append(text)

    def handle_endtag(self, tag):
        if self.dom is not None:
            self.dom.end(tag)
        if tag == "script" and self.script is not None:
            self.scripts.append("".join(self.script))
            self.script = None
        for index in range(len(self.stack) - 1, -1, -1):
            current, start, head, style, main_start, owned, opening_end = self.stack[index]
            if current != tag:
                continue
            paired = index == len(self.stack) - 1
            del self.stack[index:]
            if not (head or style or owned or main_start is not None):
                break
            close_start = self.position()
            close = re.compile(r"</" + tag + r"[ \t\r\n\f]*>", re.IGNORECASE).match(self.source, close_start)
            if (head or style or owned) and (not paired or close is None):
                raise ValueError(f"Use an explicit, correctly closed {tag} element to explore designs.")
            if head:
                self.head_end = self.utf16(close_start)
            elif style:
                if self.owned_style is not None:
                    raise ValueError("The project contains more than one design overlay.")
                self.owned_style = {"start": self.utf16(start), "end": self.utf16(close.end())}
            if owned:
                self.owned_layout_tags.extend((
                    {"start": self.utf16(start), "end": self.utf16(opening_end)},
                    {"start": self.utf16(close_start), "end": self.utf16(close.end())},
                ))
            if main_start is not None and paired and close is not None and not owned:
                self.main_blocks.append({"tag": tag, "start": self.utf16(start), "end": self.utf16(close.end()),
                                         "parent": self.utf16(main_start)})
            break


def main():
    payload = json.load(sys.stdin)
    source = payload["source"] if isinstance(payload, dict) else payload
    include_dom = isinstance(payload, dict) and payload.get("includeDom")
    parser = Inventory(source, include_dom)
    try:
        parser.feed(source)
        parser.close()
        if parser.head_end is None and not include_dom:
            raise ValueError("Use an explicit <head> and </head> in index.html to explore designs.")
    except ValueError as error:
        print(json.dumps({"error": str(error)}))
        return
    result = {
        "headEnd": parser.head_end,
        "ownedStyle": parser.owned_style,
        "mainSections": parser.main_sections,
        "mainBlocks": parser.main_blocks[:120],
        "ownedLayoutTags": parser.owned_layout_tags,
        "tags": dict(parser.tags.most_common(30)),
        "controls": parser.controls,
        "scripts": parser.scripts,
    }
    if include_dom:
        parser.dom.finish()
        result["domNodes"] = parser.dom.nodes
        result["domTruncated"] = parser.dom.truncated
    print(json.dumps(result))


if __name__ == "__main__":
    main()
