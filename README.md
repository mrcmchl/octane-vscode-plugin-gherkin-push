# Visual Studio Code for Core Software Delivery Platform

With the Core Software Delivery Platform Visual Studio Code plugin, you can do your Core Software Delivery Platform work (on stories, defects, tasks, and so on) directly within the Visual Studio Code development framework.

## Description

Using the plugin, developers can connect to an Core Software Delivery Platform workspace, view Core Software Delivery Platform items, and make updates.

The plugin supports two-way integration:
- The plugin shows work item data from Core Software Delivery Platform in VS Code;
- Changes made in VS Code impact data in Core Software Delivery Platform.

## Minimum requirements
- Core Software Delivery Platform version: 16.0.300 or later;
- VS Code version: 1.56.0 or later.

## Upload a Gherkin feature file

Open or right-click a saved `.feature` file and run **Octane: Upload Feature File as New Gherkin Test**. Review the initial field values and fill in the required fields. If the test is created but its script upload fails, rerun the command for the same file and Octane workspace to resume.

Optionally configure an existing Gherkin test as a source of field defaults in your VS Code workspace settings. Replace the example URL, IDs and field names with the values for your Octane workspace.

```json
{
  "visual-studio-code-plugin-for-alm-octane.gherkin.templates": [
    {
      "server": "https://octane.example.com",
      "space": "1001",
      "workspace": "1002",
      "testId": "12345",
      "fields": ["phase"]
    }
  ]
}
```

For an existing test, use **Octane: Upload Feature File to Existing Gherkin Test**. You can start from the file or the Octane test in My Work. Review the diff before accepting the upload. After either upload, you can apply the revision tag returned by Octane to the local file.

## Additional info

- The plugin is open source. Feel free to create a pull request if you consider that changes can be made in order to improve this extension: [VS Code plugin github page]( https://github.com/MicroFocus/octane-vscode-plugin ).
- If you have any questions regarding it, don't hesitate to ask them on our [community forum](https://community.microfocus.com/adtd/alm_octane/f/restapibeta).
- [Documentation link](https://admhelp.microfocus.com/octane/en/latest/Online/Content/UserGuide/how-work-in-VSCode.htm).


Copyright 2021-2023 Open Text