// SPDX-License-Identifier: Apache-2.0
'use strict';
'require form';
'require fs';
'require ui';
'require view';
'require rpc';

/* file write：成功 ubus 状态 0 无载荷，失败非零状态码无载荷，必须 reject:true 否则失败被吞 */
var callFileWrite = rpc.declare({
	object: 'file',
	method: 'write',
	params: [ 'path', 'data' ],
	reject: true
});

/* 依赖 ACL：read /etc/duck/config.dae、example.dae，write /etc/duck/config.dae，
   exec "/etc/init.d/duck status|start|hot_reload"、"/bin/chmod 0600 /etc/duck/config.dae"（command+params 空格精确匹配） */

var duckMonacoState = { promise: null };

function duckMonacoErr(code, message, cause) {
	var e = new Error(message);
	e.duckCode = code;
	if (cause) e.cause = cause;
	return e;
}

function duckMonacoBase() {
	try {
		if (typeof L !== 'undefined' && typeof L.resource === 'function') {
			var p = L.resource('monaco-editor/min/vs');
			if (p) return String(p).replace(/\/+$/, '');
		}
	} catch (e) { /* fallthrough */ }
	return '/luci-static/resources/monaco-editor/min/vs';
}

function duckEnsureCss(base) {
	if (document.querySelector('link[data-duck-monaco-css]')) return;
	var link = document.createElement('link');
	link.rel = 'stylesheet';
	link.setAttribute('data-duck-monaco-css', '1');
	link.href = base + '/editor/editor.main.css';
	document.head.appendChild(link);
}

function duckInjectLoader(base, bust) {
	return new Promise(function (resolve, reject) {
		var s = document.createElement('script');
		s.src = base + '/loader.js' + (bust ? ('?_duck=' + Date.now()) : '');
		s.async = true;
		s.onload = function () { resolve(); };
		s.onerror = function () {
			reject(duckMonacoErr('loader-network',
				'loader.js request failed (check ' + base + '/loader.js)'));
		};
		document.head.appendChild(s);
	});
}

/* 不配置 'vs/nls'：本包只有 nls.messages.zh-cn.js，配置 availableLanguages 会 404 */
function duckRequireEditor(base) {
	return new Promise(function (resolve, reject) {
		var req = window.require;
		if (typeof req !== 'function' || typeof req.config !== 'function')
			return reject(duckMonacoErr('no-amd-require',
				'global require is not a Monaco AMD loader'));

		if (typeof window.define !== 'function' || !window.define.amd)
			return reject(duckMonacoErr('define-missing',
				'global define is not AMD, editor.main cannot register modules'));

		try {
			req.config({
				paths: { vs: base },
				waitSeconds: 0 /* 3.7MB 首包，关闭 AMD 默认 7s 超时 */
			});
		} catch (e) {
			return reject(duckMonacoErr('amd-config',
				'require.config failed: ' + e.message, e));
		}

		var settled = false;
		var timer = window.setTimeout(function () {
			if (settled) return;
			settled = true;
			reject(duckMonacoErr('require-timeout',
				'timed out waiting for vs/editor/editor.main (60s)'));
		}, 60000);

		req(['vs/editor/editor.main'], function () {
			if (settled) return;
			settled = true;
			window.clearTimeout(timer);
			var mc = window.monaco;
			if (!mc || !mc.editor)
				return reject(duckMonacoErr('no-monaco-global',
					'editor.main executed but window.monaco is not ready'));
			resolve(mc);
		}, function (err) {
			if (settled) return;
			settled = true;
			window.clearTimeout(timer);
			var msg = (err && (err.message || String(err))) || 'unknown';
			reject(duckMonacoErr('amd-load-failed', 'AMD load failed: ' + msg, err));
		});
	});
}

/* 清除上次失败遗留的 AMD 状态，仅 LuCI 无全局 AMD 依赖，副作用可接受 */
function duckResetAmd() {
	['define', 'require', 'AMDLoader', 'monaco'].forEach(function (k) {
		try { delete window[k]; } catch (e) { try { window[k] = undefined; } catch (e2) {} }
	});
}

function duckLoadMonaco() {
	if (window.monaco && window.monaco.editor) return Promise.resolve(window.monaco);
	if (duckMonacoState.promise) return duckMonacoState.promise;

	var base = duckMonacoBase();
	duckEnsureCss(base);

	var hasAmd = (typeof window.AMDLoader !== 'undefined') ||
	             (typeof window.require === 'function' &&
	              typeof window.require.config === 'function');

	var attempt = hasAmd ? duckRequireEditor(base) : duckInjectLoader(base, false).then(function () {
		return duckRequireEditor(base);
	});

	duckMonacoState.promise = attempt.catch(function (first) {
		console.warn('[duck] monaco first load failed (' +
			(first && first.duckCode) + '), retrying once:', first);
		duckResetAmd();
		return duckInjectLoader(base, true).then(function () {
			return duckRequireEditor(base);
		});
	}).then(function (mc) {
		duckMonacoState.promise = null;
		window.__duckMonaco = mc;
		return mc;
	}, function (last) {
		duckMonacoState.promise = null;
		window.__duckMonacoError = last;
		throw last;
	});

	return duckMonacoState.promise;
}

function duckRegisterLanguage(monaco) {
	if (duckRegisterLanguage.done) return;
	duckRegisterLanguage.done = true;

	monaco.languages.register({ id: 'duck' });

	monaco.languages.setMonarchTokensProvider('duck', {
		tokenizer: {
			root: [
				[/#.*$/, 'comment'],
				[/\/\*/, 'comment', '@comment'],
				[/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/, 'string'],
				[/->|&&|!/, 'operator'],
				[/[{}()]/, 'delimiter.bracket'],
				[/[a-zA-Z_][\w\/\\^*.+\-=@$!#%]*:/, 'attribute'],
				[/[a-zA-Z_][\w\/\\^*.+\-=@$!#%]*/, 'variable']
			],
			comment: [
				[/\*\//, 'comment', '@pop'],
				[/./, 'comment']
			]
		}
	});

	monaco.languages.setLanguageConfiguration('duck', {
		brackets: [
			['{', '}'], ['[', ']'], ['(', ')'],
			['\'', '\''], ['"', '"']
		],
		autoClosingPairs: [
			{ open: '{', close: '}' },
			{ open: '[', close: ']' },
			{ open: '(', close: ')' },
			{ open: '\'', close: '\'', notIn: ['string', 'comment'] },
			{ open: '"', close: '"', notIn: ['string', 'comment'] }
		]
	});
}

return view.extend({
	editorInstance: null,

	handleSaveApply: function (ev, mode) {
		var input = document.getElementById(this.inputDomId);
		var value = input ? input.value : '';

		if (!value) {
			ui.addNotification(null,
				E('p', _('Configuration cannot be empty!')), 'error');
			return Promise.reject(new Error('Empty configuration'));
		}

		/* 保存前强制同步校验，避免 debounce 未生成 markers 时放行 */
		if (this.editorInstance && this.validateNow) {
			try { this.validateNow(); } catch (e) { /* markers 缺失则放行 */ }
		}

		if (this.editorInstance && window.monaco && window.monaco.editor) {
			var model = this.editorInstance.getModel();
			var markers = model ? window.monaco.editor.getModelMarkers({
				owner: 'duck-validator', resource: model.uri
			}) : null;

			if (markers && markers.length > 0) {
				var errorNodes = markers.map(function (marker) {
					return E('div', [ marker.message, ' ',
						_('(Line: %d)').format(marker.startLineNumber) ]);
				});
				ui.addNotification(null, E('p', [
					_('Configuration validation failed!'),
					E('br'),
					E('small', errorNodes)
				]), 'error');
				return Promise.reject(new Error('Invalid configuration'));
			}
		}

		/* exec_direct 只 resolve stdout，判断退出码须用 fs.exec */
		var execDirect = function (cmd, args) {
			return L.resolveDefault(fs.exec_direct(cmd, args), null);
		};

		return callFileWrite('/etc/duck/config.dae', value)
			/* 兜底：旧版 rpc.js 无 reject 选项时，失败以非零码 resolve */
			.then(function (rc) {
				if (rc != null && rc !== 0)
					throw new Error('file write failed (ubus code %d)'.format(rc));
			})
			.then(function () {
				return L.resolveDefault(
					fs.exec_direct('/bin/chmod', ['0600', '/etc/duck/config.dae']), null);
			})
			.then(function () {
				return fs.exec('/etc/init.d/duck', ['status']);
			})
			.then(function (res) {
				if (!res || res.code !== 0)
					return execDirect('/etc/init.d/duck', ['start']);
				return execDirect('/etc/init.d/duck', ['hot_reload']);
			})
			.then(function () {
				ui.addNotification(null,
					E('p', _('Configuration saved and applied successfully.')), 'info');
			})
			.catch(function (e) {
				var msg = (e && e.message) || String(e);
				console.warn('[duck] save failed:', e);
				/* 失败提示在此完整展示，resolve 以避免 LuCI 全局兜底重复弹窗 */
				ui.addNotification(null,
					E('p', _('Failed to save configuration: %s').format(msg)), 'error');
			});
	},

	load: function () {
		return fs.read_direct('/etc/duck/config.dae', 'text')
			.then(function (content) {
				return content ?? '';
			})
			.catch(function (e) {
				var msg = (e && e.message) || String(e);
				if (msg.indexOf('NotFoundError') !== -1)
					return fs.read_direct('/etc/duck/example.dae', 'text')
						.then(function (content) {
							return content ?? '';
						})
						.catch(function (e2) {
							return '';
						});
				ui.addNotification(null,
					E('p', [_('Failed to read configuration: '), msg]));
				return '';
			});
	},

	syncValue: function (value) {
		var input = document.getElementById(this.inputDomId);
		if (input) input.value = value;
		if (!this.formvalue || typeof this.formvalue !== 'object')
			this.formvalue = {};
		this.formvalue.cbid_duck_config__configuration = value;
	},

	createEditor: function (monaco, el, content) {
		var self = this;
		var prefersDarkMode = window.matchMedia('(prefers-color-scheme: dark)').matches;

		duckRegisterLanguage(monaco);

		var editor = monaco.editor.create(el, {
			value: content,
			language: 'duck',
			theme: prefersDarkMode ? 'vs-dark' : 'vs',
			automaticLayout: true,
			minimap: { enabled: false },
			scrollBeyondLastLine: false,
			lineNumbers: 'on',
			tabSize: 4,
			wordWrap: 'on'
		});
		self.editorInstance = editor;

		var validateTimer = null;

		function validateDuckConfig() {
			if (!self.editorInstance) return;
			var model = self.editorInstance.getModel();
			if (!model) return;
			var lines = model.getValue().split('\n');
			var markers = [];
			monaco.editor.setModelMarkers(model, 'duck-validator', []);

			var bracketStack = [];
			var unmatchedBrackets = [];

			/* 状态机跳过字符串与块注释中的括号，避免对合法配置误报 */
			var inBlockComment = false;

			for (var i = 0; i < lines.length; i++) {
				var line = lines[i];
				if (!inBlockComment && line.trim().startsWith('#')) continue;

				for (var j = 0; j < line.length; j++) {
					var char = line[j];

					if (inBlockComment) {
						if (char === '*' && line[j + 1] === '/') { inBlockComment = false; j++; }
						continue;
					}
					if (char === '/' && line[j + 1] === '*') { inBlockComment = true; j++; continue; }

					if (char === '"' || char === '\'') {
						var quote = char;
						j++;
						while (j < line.length) {
							if (line[j] === '\\') { j += 2; continue; }
							if (line[j] === quote) break;
							j++;
						}
						continue;
					}

					if (char === '{' || char === '[' || char === '(') {
						bracketStack.push({ line: i + 1, char: char, pos: j });
					} else if (char === '}' || char === ']' || char === ')') {
						var opener = char === '}' ? '{' : (char === ']' ? '[' : '(');
						if (bracketStack.length > 0 &&
						    bracketStack[bracketStack.length - 1].char === opener) {
							bracketStack.pop();
						} else {
							unmatchedBrackets.push({ line: i + 1, pos: j, type: 'closing' });
						}
					}
				}
			}

			unmatchedBrackets.forEach(function (bracket) {
				markers.push({
					severity: monaco.MarkerSeverity.Error,
					message: bracket.type === 'closing'
						? _('Found unmatched closing bracket')
						: _('Found unmatched opening bracket'),
					startLineNumber: bracket.line,
					startColumn: bracket.pos + 1,
					endLineNumber: bracket.line,
					endColumn: bracket.pos + 2
				});
			});

			bracketStack.forEach(function (bracket) {
				markers.push({
					severity: monaco.MarkerSeverity.Error,
					message: _('Unclosed bracket'),
					startLineNumber: bracket.line,
					startColumn: bracket.pos + 1,
					endLineNumber: bracket.line,
					endColumn: bracket.pos + 2
				});
			});

			if (inBlockComment) {
				markers.push({
					severity: monaco.MarkerSeverity.Error,
					message: _('Unclosed block comment'),
					startLineNumber: lines.length,
					startColumn: 1,
					endLineNumber: lines.length,
					endColumn: 2
				});
			}

			monaco.editor.setModelMarkers(model, 'duck-validator', markers);
		}

		self.validateNow = validateDuckConfig;

		editor.onDidChangeModelContent(function () {
			self.syncValue(editor.getValue());
			if (validateTimer) window.clearTimeout(validateTimer);
			validateTimer = window.setTimeout(validateDuckConfig, 500);
		});

		window.setTimeout(validateDuckConfig, 800);

		try {
			self._mql = window.matchMedia('(prefers-color-scheme: dark)');
			self._onThemeChange = function (e) {
				if (self.editorInstance)
					self.editorInstance.updateOptions({ theme: e.matches ? 'vs-dark' : 'vs' });
			};
			self._mql.addEventListener('change', self._onThemeChange);
		} catch (e) { /* 老浏览器 */ }

		window.requestAnimationFrame(function () { editor.layout(); });
		window.setTimeout(function () { editor.layout(); }, 300);

		if (window.ResizeObserver) {
			self.ro = new window.ResizeObserver(function () { editor.layout(); });
			self.ro.observe(el);
		}

		/* DOM 移除（路由切换）时：dispose、断开全部监听、标记废弃 */
		if (window.MutationObserver) {
			self.domObserver = new MutationObserver(function () {
				if (self._domCheckScheduled) return;
				self._domCheckScheduled = window.requestAnimationFrame(function () {
					self._domCheckScheduled = null;
					if (!el.isConnected && self.editorInstance) {
						self.cancelled = true;
						try { self.editorInstance.dispose(); } catch (e) { /* noop */ }
						self.editorInstance = null;
						if (self.ro) self.ro.disconnect();
						if (self._onResize)
							window.removeEventListener('resize', self._onResize);
						if (self._mql && self._onThemeChange) {
							try { self._mql.removeEventListener('change', self._onThemeChange); }
							catch (e) { /* noop */ }
						}
						if (validateTimer) window.clearTimeout(validateTimer);
						self.domObserver.disconnect();
					}
				});
			});
			self.domObserver.observe(document.body, { childList: true, subtree: true });
		}

		self._onResize = function () {
			if (self.editorInstance) self.editorInstance.layout();
		};
		window.addEventListener('resize', self._onResize);

		self.syncValue(editor.getValue());
	},

	fallbackEditor: function (el, content) {
		var self = this;
		var ta = E('textarea', {
			style: 'width:100%;height:500px;box-sizing:border-box;' +
			       'font-family:monospace;font-size:13px;',
			spellcheck: 'false',
			'aria-label': _('Configuration')
		});
		ta.value = content;
		ta.addEventListener('input', function () { self.syncValue(ta.value); });
		if (el && el.parentNode) el.parentNode.replaceChild(ta, el);
		self.syncValue(ta.value);
	},

	mountEditor: function (content) {
		var self = this;
		var tries = 0;

		function attempt() {
			if (self.cancelled) return;

			var el = document.getElementById(self.editorDomId);
			if (!el || !el.isConnected) {
				if (++tries < 100) return void window.setTimeout(attempt, 100);
				return;
			}

			if (self.editorInstance) {
				var node = self.editorInstance.getContainerDomNode();
				if (node && node.isConnected) {
					if (self.editorInstance.getValue() !== content)
						self.editorInstance.setValue(content);
					self.editorInstance.layout();
					return;
				}
				try { self.editorInstance.dispose(); } catch (e) {}
				self.editorInstance = null;
			}

			duckLoadMonaco().then(function (monaco) {
				if (self.cancelled) return;
				if (!el.isConnected) {
					tries = 0;
					return void window.setTimeout(attempt, 100);
				}
				self.createEditor(monaco, el, content);
			}).catch(function (err) {
				if (self.cancelled) return;
				var code = (err && err.duckCode) || 'unknown';
				console.error('[duck] monaco load failed [' + code + ']:', err);
				ui.addNotification(null, E('p', [
					_('Code editor failed to load'), ' [' + code + '] ',
					_('— plain text mode is used instead.')
				]), 'error');
				self.fallbackEditor(el, content);
			});
		}

		attempt();
	},

	render: function (content) {
		var m, s;
		var self = this;
		self.formvalue = {};

		/* 实例级唯一 id，避免固定 id 在快速导航下的多实例竞态 */
		self.editorDomId = 'duck_code_editor_' + Math.random().toString(36).substring(2, 10);
		self.inputDomId = 'duck_config_value_' + Math.random().toString(36).substring(2, 10);

		var css = E('style', {}, `
			#${self.editorDomId} { height: 500px; width: 100%; border: 1px solid #ccc; }
			@media (prefers-color-scheme: dark) {
				#${self.editorDomId} { border-color: #555; }
			}
		`);

		m = new form.Map('duck', _('Configuration'),
			_('Here you can edit dae configuration. It will be hot-reloaded automatically after apply.'));

		m.onValidate = function (map, data) { self.formvalue = data; };
		m.submitSave = function () { return false; };

		s = m.section(form.TypedSection);
		s.anonymous = true;
		s.render = function () {
			return E('div', { 'class': 'cbi-section' }, [
				css,
				E('div', { id: self.editorDomId }),
				E('div', { 'class': 'cbi-page-actions' }, [
					E('button', {
						'class': 'cbi-button cbi-button-apply important',
						'click': ui.createHandlerFn(self, 'handleSaveApply')
					}, _('Save & Apply'))
				]),
				E('input', {
					type: 'hidden',
					id: self.inputDomId,
					name: 'cbid.duck.config._configuration',
					value: content
				})
			]);
		};

		var formEl = m.render();
		window.setTimeout(function () { self.mountEditor(content); }, 0);

		return formEl;
	}
});
