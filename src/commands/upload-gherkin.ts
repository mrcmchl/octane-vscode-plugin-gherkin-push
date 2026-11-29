import * as vscode from 'vscode';
import { createHash } from 'crypto';
import { AstBuilder, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin';
import { IdGenerator } from '@cucumber/messages';
import { MyWorkItem } from '../treeview/my-work-provider';
import { GherkinField, OctaneService } from '../octane/service/octane-service';

const extensionId = 'visual-studio-code-plugin-for-alm-octane';
const revisionTag = /^@TID(\d+)REV([\d.]+)$/;
const reservedFields = new Set([
    'id', 'type', 'subtype', 'name', 'script', 'revision', 'covered_content',
    'bdd_spec', 'linked_bdd_specs', 'owner_bdd_spec'
]);

type Workspace = ReturnType<OctaneService['gherkinWorkspace']>;
type Template = { server: string; space: string; workspace: string; testId: string; fields?: string[] };
type Binding = { id: string; pending: boolean; serverHash?: string; localTag?: string };

function inspectFeature(script: string) {
    const parser = new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher());
    const feature = parser.parse(script.replace(/^\uFEFF/, '')).feature;
    if (!feature?.name.trim()) {
        throw new Error('The Gherkin file must contain a named feature.');
    }
    const tags = feature.tags.filter(tag => /^@(?:TID|BSPID)\d/.test(tag.name));
    if (tags.length > 1 || (tags[0] && !revisionTag.test(tags[0].name))) {
        throw new Error('This command supports classic Gherkin tests with at most one Octane test revision tag.');
    }
    const tag = tags[0];
    return { name: feature.name, line: feature.location.line - 1, tag, id: tag && revisionTag.exec(tag.name)?.[1] };
}

function withoutRevision(script: string, feature?: ReturnType<typeof inspectFeature>) {
    if (!feature?.tag) {
        return script;
    }
    const lines = script.split(/(?<=\n)/);
    const { line, column = 1 } = feature.tag.location;
    const index = line - 1;
    const original = lines[index];
    const remaining = original.slice(0, column - 1) + original.slice(column - 1 + feature.tag.name.length);
    lines[index] = remaining.trim() ? remaining : '';
    if (index > 0 && /^\s*#Auto generated (?:Octane|NGA) revision tag\s*$/i.test(lines[index - 1])) {
        lines[index - 1] = '';
    }
    return lines.join('');
}

function comparableScript(script: string, feature?: ReturnType<typeof inspectFeature>) {
    return withoutRevision(script, feature).replace(/\r\n/g, '\n').trim();
}

function normalizeField(value: unknown): unknown {
    if (!value || typeof value !== 'object') {
        return value;
    }
    if ('data' in value && Array.isArray(value.data)) {
        return { data: value.data.map(normalizeField) };
    }
    if ('id' in value && 'type' in value) {
        return { id: value.id, type: value.type };
    }
    return value;
}

function parseField(field: GherkinField, input: string): unknown {
    switch (field.field_type) {
        case 'boolean':
        case 'integer':
        case 'float':
        case 'double':
        case 'reference':
        case 'multi_reference':
            return JSON.parse(input);
        default:
            return input;
    }
}

function failureMessage(error: unknown): string {
    const failure = error as {
        message?: string;
        response?: { data?: { description_translated?: string; description?: string } };
    };
    const details = failure?.response?.data;
    return details?.description_translated ?? details?.description ?? failure?.message ?? String(error);
}

async function createTest(workspace: Workspace, uri: vscode.Uri, featureName: string, checkCurrent: () => void) {
    const config = vscode.workspace.getConfiguration(extensionId, uri);
    const templates = config.get<Template[]>('gherkin.templates', []).filter(template =>
        template.server?.replace(/\/+$/, '') === workspace.server?.replace(/\/+$/, '') &&
        template.space === String(workspace.space) && template.workspace === String(workspace.workspace));
    if (templates.length > 1) {
        throw new Error('Configure only one Gherkin template for this Octane workspace.');
    }
    const templateId = templates[0]?.testId?.trim();
    const requested = new Set(templates[0]?.fields ?? ['phase']);
    const metadata = (await workspace.fields()).filter(field => field.editable !== false && !reservedFields.has(field.name));
    const templateFields = metadata.filter(field => requested.has(field.name));
    const values: Record<string, unknown> = { name: featureName };
    if (templateId) {
        if (!/^\d+$/.test(templateId)) {
            throw new Error('Configure an Octane Gherkin template test ID using digits only.');
        }
        if (templateFields.length) {
            const template = await workspace.test(templateId, templateFields.map(field => field.name));
            for (const field of templateFields) {
                const value = normalizeField(template[field.name]);
                if (value !== null && value !== undefined) {
                    values[field.name] = value;
                }
            }
        }
    }
    const fields: GherkinField[] = [{ name: 'name', label: 'Name', field_type: 'string', required: true }, ...metadata];
    const initiallyVisible = fields.filter(field => field.required || field.name in values);
    let showAll = false;
    let error: string | undefined;

    while (true) {
        const missing = initiallyVisible.filter(field => values[field.name] === undefined);
        const save = { label: 'Create Gherkin test and upload', field: undefined };
        const more = { label: 'Show all editable fields', field: undefined };
        const choices = (showAll ? fields : initiallyVisible).map(field => ({
            label: field.label || field.name,
            description: values[field.name] === undefined ? '(empty)' : JSON.stringify(values[field.name]),
            detail: field.required ? `${field.name} · required` : field.name,
            field
        }));
        const selected = await vscode.window.showQuickPick([save, ...choices, ...(showAll ? [] : [more])], {
            title: `New Gherkin test · ${workspace.label}`,
            placeHolder: error ?? 'Review the prefilled values or select a field to edit.',
            ignoreFocusOut: true,
            matchOnDetail: true
        });
        if (!selected) {
            return undefined;
        }
        if (selected === more) {
            showAll = true;
            continue;
        }
        if (selected === save) {
            if (missing.length) {
                error = `Fill in ${missing.map(field => field.label).join(', ')}.`;
                continue;
            }
            checkCurrent();
            try {
                return await workspace.create(values);
            } catch (failure) {
                // Validation failures can be corrected in the form. Do not retry an ambiguous POST.
                if (![400, 422].includes(statusOf(failure) ?? 0)) {
                    throw failure;
                }
                error = failureMessage(failure);
                showAll = true;
                continue;
            }
        }
        if (selected.field) {
            const field = selected.field.field_type_data?.multiple && selected.field.field_type === 'reference'
                ? { ...selected.field, field_type: 'multi_reference' }
                : selected.field;
            if (['reference', 'multi_reference'].includes(field.field_type)) {
                const picked = await pickReferences(workspace, field, values[field.name]);
                if (picked === 'cancel') {
                    continue;
                }
                if (picked !== undefined) {
                    if (picked === null) {
                        delete values[field.name];
                    } else {
                        values[field.name] = picked;
                    }
                    error = undefined;
                    continue;
                }
            }
            const value = values[field.name];
            const input = await vscode.window.showInputBox({
                title: field.label || field.name,
                value: value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value),
                prompt: field.field_type === 'reference'
                    ? 'Enter an Octane reference as JSON, e.g. {"id":"1001","type":"phase"}.'
                    : field.field_type === 'multi_reference'
                        ? 'Enter Octane references as JSON, e.g. {"data":[{"id":"1001","type":"application_module"}]}.'
                        : 'Enter the Octane field value.',
                validateInput: text => {
                    if (!text.trim()) {
                        return field.required ? 'This field is required.' : undefined;
                    }
                    try {
                        const parsed = parseField(field, text);
                        if (parsed === null || (field.field_type === 'reference' && !isReference(parsed)) ||
                            (field.field_type === 'multi_reference' && !(
                                Array.isArray((parsed as { data?: unknown }).data) &&
                                (parsed as { data: unknown[] }).data.every(isReference)
                            )) ||
                            (field.field_type === 'boolean' && typeof parsed !== 'boolean') ||
                            (field.field_type === 'integer' && !Number.isInteger(parsed)) ||
                            (['float', 'double'].includes(field.field_type) && !Number.isFinite(parsed))) {
                            return 'Enter a value matching the Octane field type.';
                        }
                    } catch {
                        return 'Enter valid JSON for this field.';
                    }
                    return undefined;
                }
            });
            if (input !== undefined) {
                if (input.trim()) {
                    values[field.name] = parseField(field, input);
                } else {
                    delete values[field.name];
                }
                error = undefined;
            }
        }
    }
}

async function pickReferences(workspace: Workspace, field: GherkinField, current: unknown) {
    const manual = { label: 'Enter Octane reference IDs manually', reference: undefined };
    let options: Awaited<ReturnType<Workspace['references']>>;
    try {
        options = await workspace.references(field);
    } catch {
        return undefined;
    }
    if (!options.length) {
        return undefined;
    }
    const selectedValues = current && typeof current === 'object' && 'data' in current && Array.isArray(current.data)
        ? current.data
        : [current];
    const entries = options.map(({ id, name, type }) => ({
        label: name,
        description: `${type} #${id}`,
        picked: selectedValues.some(value => value?.type === type && String(value?.id) === String(id)),
        reference: { id, type }
    }));
    const title = field.label || field.name;
    if (field.field_type === 'multi_reference') {
        const selected = await vscode.window.showQuickPick([manual, ...entries], { title, canPickMany: true });
        if (!selected) {
            return 'cancel';
        }
        if (selected.includes(manual)) {
            return undefined;
        }
        return selected.length ? { data: selected.map(entry => entry.reference) } : null;
    }
    const clear = { label: 'Clear field', reference: undefined };
    const selected = await vscode.window.showQuickPick([manual, ...entries, ...(field.required ? [] : [clear])], { title });
    return !selected ? 'cancel' : selected === clear ? null : selected.reference;
}

function scriptHash(script: string): string {
    return createHash('sha256').update(script).digest('hex');
}

function isReference(value: unknown): boolean {
    return !!value && typeof value === 'object' && 'id' in value && 'type' in value &&
        /^\d+$/.test(String(value.id)) && typeof value.type === 'string' && !!value.type;
}

function statusOf(error: unknown): number | undefined {
    return (error as { response?: { status?: number }; statusCode?: number })?.response?.status ??
        (error as { statusCode?: number })?.statusCode;
}

export function registerGherkinUploadCommands(context: vscode.ExtensionContext) {
    const previewScheme = 'octane-gherkin-preview';
    let previewNumber = 0;
    const previews = new Map<string, string>();
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(previewScheme, {
        provideTextDocumentContent: uri => previews.get(uri.toString()) ?? ''
    }));
    let uploading = false;
    const run = async (create: boolean, source?: vscode.Uri | MyWorkItem) => {
        if (uploading) {
            void vscode.window.showWarningMessage('An Octane feature upload is already in progress.');
            return;
        }
        uploading = true;
        let createdId: string | undefined;
        try {
            const workspace = OctaneService.getInstance().gherkinWorkspace();
            const target = source instanceof vscode.Uri ? undefined : source?.entity;
            const selected = source instanceof vscode.Uri ? source : target ? undefined : vscode.window.activeTextEditor?.document.uri;
            const uri = selected?.path.toLowerCase().endsWith('.feature') && selected.scheme !== 'untitled'
                ? selected
                : (await vscode.window.showOpenDialog({ filters: { Gherkin: ['feature'] } }))?.[0];
            if (!uri) {
                return;
            }
            const document = await vscode.workspace.openTextDocument(uri);
            if (document.isDirty) {
                throw new Error('Save the feature file before uploading it.');
            }
            const script = document.getText();
            const feature = inspectFeature(script);
            const checkCurrent = () => {
                if (!workspace.isCurrent() || document.isClosed || document.isDirty || document.getText() !== script) {
                    throw new Error('The Octane session or feature file changed. Restart the upload.');
                }
            };
            const key = `gherkin-upload:${workspace.key}:${uri.toString()}`;
            const binding = context.workspaceState.get<Binding>(key);
            const remember = (value: Binding) => context.workspaceState.update(key, value);
            const explicitId = target?.id === undefined ? undefined : String(target.id);
            if ((explicitId && target?.subtype !== 'gherkin_test') ||
                (binding && ((feature.id && feature.id !== binding.id) || (explicitId && explicitId !== binding.id))) ||
                (explicitId && feature.id && explicitId !== feature.id)) {
                throw new Error('The feature file and selected Octane target identify different tests.');
            }
            let id = binding?.id ?? explicitId ?? feature.id;
            let remote: string | undefined;
            let uploadRequired = true;
            if (create && !id) {
                id = await createTest(workspace, uri, feature.name, checkCurrent);
                if (!id) {
                    return;
                }
                createdId = id;
                await remember({ id, pending: true });
            } else {
                if (create && !binding?.pending) {
                    throw new Error('This feature is already associated with an Octane test. Use the existing-test upload command.');
                }
                if (!id) {
                    id = await vscode.window.showInputBox({
                        prompt: `Enter the existing Gherkin test ID in ${workspace.label}`,
                        validateInput: value => /^\d+$/.test(value.trim()) ? undefined : 'Enter a numeric test ID.'
                    });
                    id = id?.trim();
                    if (!id) {
                        return;
                    }
                }
                const test = await workspace.test(id, ['id', 'name']);
                const readForReview = async (testId: string) => {
                    try {
                        return await workspace.read(testId);
                    } catch (error) {
                        if (binding?.pending && statusOf(error) === 404) {
                            return '';
                        }
                        throw error;
                    }
                };
                remote = await readForReview(id);
                const serverFeature = remote.trim() ? inspectFeature(remote) : undefined;
                if (!serverFeature && (feature.tag || binding?.serverHash)) {
                    throw new Error('Octane no longer has the expected script. Verify the target before uploading.');
                }
                uploadRequired = comparableScript(remote, serverFeature) !== comparableScript(script, feature);
                if (uploadRequired && serverFeature) {
                    const preview = vscode.Uri.from({ scheme: previewScheme, path: `/${++previewNumber}/Octane-${id}.feature` });
                    previews.set(preview.toString(), remote);
                    try {
                        await vscode.commands.executeCommand('vscode.diff', preview, uri, `Octane #${id} ↔ Local feature`);
                    } finally {
                        previews.delete(preview.toString());
                    }
                    const matchesPreviousUpload = binding?.serverHash === scriptHash(remote) &&
                        binding?.localTag === feature.tag?.name;
                    const hasConflict = binding?.serverHash && binding.localTag === feature.tag?.name
                        ? !matchesPreviousUpload
                        : !!feature.tag && feature.tag.name !== serverFeature.tag?.name;
                    if (hasConflict) {
                        throw new Error('Octane has a different script revision. Merge the server changes before uploading.');
                    }
                    if (binding?.pending) {
                        throw new Error('The newly created test already has a different script. Review the diff and reconcile the two versions.');
                    }
                }
                if (uploadRequired || (!binding && !feature.tag)) {
                    const confirm = await vscode.window.showWarningMessage(
                        `Use Octane Gherkin test #${id} (${test.name}) in ${workspace.label}?`,
                        uploadRequired ? 'Upload local script' : 'Confirm association'
                    );
                    if (!confirm) {
                        return;
                    }
                }
                if (uploadRequired) {
                    checkCurrent();
                    if (await readForReview(id) !== remote) {
                        throw new Error('The server script changed during review. Restart the upload.');
                    }
                }
            }

            checkCurrent();
            if (uploadRequired) {
                await workspace.write(id, withoutRevision(script, feature));
            }
            const saved = await workspace.read(id);
            const savedFeature = inspectFeature(saved);
            const savedTag = savedFeature.tag;
            const savedBinding = { id, pending: false, serverHash: scriptHash(saved), localTag: feature.tag?.name };
            await remember(savedBinding);
            if (savedTag && savedTag.name !== feature.tag?.name &&
                await vscode.window.showInformationMessage(
                    `Octane test #${id} is up to date. Apply the server revision tag locally?`,
                    'Apply tag'
                ) === 'Apply tag') {
                checkCurrent();
                const edit = new vscode.WorkspaceEdit();
                if (feature.tag) {
                    const start = new vscode.Position(feature.tag.location.line - 1, (feature.tag.location.column ?? 1) - 1);
                    edit.replace(uri, new vscode.Range(start, start.translate(0, feature.tag.name.length)), savedTag.name);
                } else {
                    edit.insert(uri, new vscode.Position(feature.line, 0),
                        `${savedTag.name}${document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'}`);
                }
                if (!await vscode.workspace.applyEdit(edit)) {
                    throw new Error('Upload completed, but the revision tag could not be applied locally.');
                }
                if (await document.save()) {
                    await remember({ ...savedBinding, localTag: savedTag.name });
                } else {
                    void vscode.window.showWarningMessage('Upload completed. Save the feature file to keep the new revision tag.');
                }

            } else if (!savedTag || savedTag.name === feature.tag?.name) {
                void vscode.window.showInformationMessage(`Octane test #${id} is up to date.`);
            }
            void vscode.commands.executeCommand(`${extensionId}.myTests.refreshEntry`);
        } catch (error) {
            const prefix = createdId ? `Octane created test #${createdId}. If the script is missing, retry the upload for this ID. ` : '';
            void vscode.window.showErrorMessage(prefix + failureMessage(error));
        } finally {
            uploading = false;
        }
    };

    context.subscriptions.push(
        vscode.commands.registerCommand(`${extensionId}.myTests.upload`, source => run(false, source)),
        vscode.commands.registerCommand(`${extensionId}.myTests.createFromFeature`, source => run(true, source))
    );
}
