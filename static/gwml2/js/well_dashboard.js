(function ($) {
  let allOrganisations = [];
  let allCountries = [];
  let selectedCountries = [];
  let filterOptionOrganisations = [];
  let selectedOrganisations = [];
  // Which side panel filter is applied: 'countries' or 'organisations'.
  let filterMode = 'countries';
  let lengthOfTimeSeriesChart = null;
  let numberOfStationsChart = null;
  let selectedDashboardNumberStations = 'all';
  let numberOfStationsOrder = 'name';
  let lengthOfTimeSeriesOrder = 'name';
  // Charts group by 'country' or 'organisation'.
  let numberOfStationsGroupBy = 'country';
  let lengthOfTimeSeriesGroupBy = 'country';
  // Country id -> name, for every country returned by the API.
  let countryNames = {};
  let qualityControlStatisticUrl = null;
  let qualityStatsDebounceTimer = null;
  let qualityStatsXhr = null;

  let QUALITY_STATS_DEBOUNCE_DELAY = 1000;

  let QUALITY_STAT_FIELDS = {
    no_flag: 'count_no_flag',
    with_flag: 'count_with_flag',
    groundwater_level_time_gap_num: 'count_groundwater_level_time_gap_num',
    groundwater_level_value_gap_num: 'count_groundwater_level_value_gap_num',
    groundwater_level_strange_value_num:
      'count_groundwater_level_strange_value_num'
  };

  let ANIMATION_DURATION = 500;
  let RECENTLY_UPDATED_YEARS = 2;

  let COUNTRY_STAT_FIELDS = [
    'count_well', 'count_well_with_level', 'count_well_with_quality',
    'count_spring', 'count_measurement_level', 'count_measurement_quality'
  ];

  function computeStats(organisations) {
    // Countries automatically connected to the GGMN: unique countries of
    // GGMN organisations whose data is harvested from an API. Several
    // organisations of one country count as one country.
    let connectedCountries = {};
    $.each(organisations, function (index, organisation) {
      if (
        organisation.data_is_from_api && organisation.is_ggmn &&
        organisation.country_id
      ) {
        connectedCountries[String(organisation.country_id)] = true;
      }
    });
    return {
      count_organisation: organisations.length,
      count_automatic_connection: Object.keys(connectedCountries).length
    };
  }

  function combineCountryFieldStats(a, b) {
    let combined = {};
    $.each(COUNTRY_STAT_FIELDS, function (index, field) {
      combined[field] = (a[field] || 0) + (b[field] || 0);
    });
    let starts = [a.data_date_start, b.data_date_start].filter(Boolean);
    let ends = [a.data_date_end, b.data_date_end].filter(Boolean);
    combined.data_date_start = starts.length ? starts.reduce(
      function (min, d) {
        return new Date(d) < new Date(min) ? d : min;
      }
    ) : null;
    combined.data_date_end = ends.length ? ends.reduce(
      function (max, d) {
        return new Date(d) > new Date(max) ? d : max;
      }
    ) : null;
    return combined;
  }

  function countryStats(country, showGGMN, showObservationsRepository) {
    let repository = country.statistic_observations_repository || {};
    let ggmn = country.statistic_ggmn || {};

    if (showGGMN && showObservationsRepository) {
      return combineCountryFieldStats(repository, ggmn);
    }
    if (showGGMN) {
      return ggmn;
    }
    if (showObservationsRepository) {
      return repository;
    }
    return null;
  }

  function isRecentlyUpdated(dateEnd) {
    if (!dateEnd) {
      return false;
    }
    let threshold = new Date();
    threshold.setFullYear(
      threshold.getFullYear() - RECENTLY_UPDATED_YEARS
    );
    return new Date(dateEnd) >= threshold;
  }

  function computeCountryStats(countries, showGGMN, showObservationsRepository) {
    let totals = {
      count_country: 0,
      count_country_recently_updated: 0
    };
    $.each(COUNTRY_STAT_FIELDS, function (index, field) {
      totals[field] = 0;
    });
    $.each(countries, function (index, country) {
      let stats = countryStats(
        country, showGGMN, showObservationsRepository
      );
      if (!stats || (stats.count_well || 0) <= 0) {
        return;
      }
      totals.count_country += 1;
      if (isRecentlyUpdated(stats.data_date_end)) {
        totals.count_country_recently_updated += 1;
      }
      $.each(COUNTRY_STAT_FIELDS, function (index, field) {
        totals[field] += stats[field] || 0;
      });
    });
    return totals;
  }

  function isCountryOrganisationVisible(organisation) {
    if (!organisation.country_id) {
      // No country assigned: treat the organisation as belonging to
      // every country, so it stays visible as long as at least one
      // country is selected.
      return selectedCountries.length > 0;
    }
    return selectedCountries.indexOf(String(organisation.country_id)) !== -1;
  }

  function getActiveDataTypes() {
    let filters = [];
    $('#dashboard-data-type .dashboard-toggle.active').each(function () {
      filters.push($(this).data('type'));
    });
    return {
      showGGMN: filters.indexOf('ggmn') !== -1,
      showObservationsRepository: filters.indexOf('observations_repository') !== -1
    };
  }

  function isOrganisationSelected(organisation) {
    return selectedOrganisations.indexOf(String(organisation.id)) !== -1;
  }

  function filterOrganisations(organisations, showGGMN, showObservationsRepository) {
    return $.grep(organisations, function (organisation) {
      let visible = filterMode === 'organisations'
        ? isOrganisationSelected(organisation)
        : isCountryOrganisationVisible(organisation);
      if (!visible) {
        return false;
      }
      if (organisation.is_ggmn) {
        return showGGMN;
      }
      return showObservationsRepository;
    });
  }

  function filterCountries(countries) {
    return $.grep(countries, function (country) {
      return selectedCountries.indexOf(String(country.id)) !== -1;
    });
  }

  function organisationStats(organisation) {
    return $.extend({}, organisation.data_stats || {}, {
      data_date_start: organisation.data_date_start,
      data_date_end: organisation.data_date_end
    });
  }

  /** Country totals derived from the selected organisations */
  function computeOrganisationStats(organisations) {
    let totals = {
      count_country: 0,
      count_country_recently_updated: 0
    };
    $.each(COUNTRY_STAT_FIELDS, function (index, field) {
      totals[field] = 0;
    });
    let countries = {};
    $.each(organisations, function (index, organisation) {
      let stats = organisationStats(organisation);
      if ((stats.count_well || 0) <= 0) {
        return;
      }
      $.each(COUNTRY_STAT_FIELDS, function (index, field) {
        totals[field] += stats[field] || 0;
      });
      if (!organisation.country_id) {
        return;
      }
      let key = String(organisation.country_id);
      countries[key] = countries[key] ||
        isRecentlyUpdated(stats.data_date_end);
    });
    $.each(countries, function (key, recentlyUpdated) {
      totals.count_country += 1;
      if (recentlyUpdated) {
        totals.count_country_recently_updated += 1;
      }
    });
    return totals;
  }

  /** Aggregate organisations' stats per country */
  function groupOrganisationsByCountry(organisations) {
    let grouped = {};
    $.each(organisations, function (index, organisation) {
      if (!organisation.country_id) {
        return;
      }
      let key = String(organisation.country_id);
      let stats = organisationStats(organisation);
      grouped[key] = grouped[key]
        ? combineCountryFieldStats(grouped[key], stats)
        : combineCountryFieldStats({}, stats);
    });
    return $.map(grouped, function (stats, countryId) {
      return {
        name: countryNames[countryId] || 'Unknown country',
        stats: stats
      };
    });
  }

  /** Items plotted in a chart, group by country or organisations */
  function getChartItems(groupBy, showGGMN, showObservationsRepository) {
    let organisations = filterOrganisations(
      allOrganisations, showGGMN, showObservationsRepository
    );
    if (groupBy === 'organisation') {
      return $.map(organisations, function (organisation) {
        return {
          name: organisation.name,
          stats: organisationStats(organisation)
        };
      });
    }
    if (filterMode === 'organisations') {
      return groupOrganisationsByCountry(organisations);
    }
    return $.map(filterCountries(allCountries), function (country) {
      return {
        name: country.name,
        stats: countryStats(country, showGGMN, showObservationsRepository)
      };
    });
  }

  function renderStats() {
    let dataType = getActiveDataTypes();
    let showGGMN = dataType.showGGMN;
    let showObservationsRepository = dataType.showObservationsRepository;

    let filtered = filterOrganisations(
      allOrganisations, showGGMN, showObservationsRepository
    );
    let totals = computeStats(filtered);
    $.extend(
      totals,
      filterMode === 'organisations'
        ? computeOrganisationStats(filtered)
        : computeCountryStats(
          filterCountries(allCountries), showGGMN, showObservationsRepository
        )
    );
    $.each(totals, function (key, value) {
      let $cell = $('[data-stat="' + key + '"]');
      let from = WellDashboardUtils.parseNumber($cell.text());
      let to = Number(value) || 0;
      WellDashboardUtils.animateStat($cell, from, to, ANIMATION_DURATION);
    });

    renderLengthOfTimeSeriesChart();
    renderNumberOfStationsChart();
    renderQualityStats();
  }

  function getThemeColors() {
    return {
      primary: getComputedStyle(document.documentElement)
        .getPropertyValue('--dashboard-color-primary').trim(),
      secondary: getComputedStyle(document.documentElement)
        .getPropertyValue('--dashboard-color-accent').trim()
    };
  }

  function renderLengthOfTimeSeriesChart() {
    let dataType = getActiveDataTypes();
    let showGGMN = dataType.showGGMN;
    let showObservationsRepository = dataType.showObservationsRepository;

    let themeColors = getThemeColors();
    let primaryColor = themeColors.primary;
    let secondaryColor = themeColors.secondary;

    let items = getChartItems(
      lengthOfTimeSeriesGroupBy, showGGMN, showObservationsRepository
    );
    let countries = $.map(items, function (item) {
      let stats = item.stats;
      if (!stats || !stats.data_date_start || !stats.data_date_end) {
        return null;
      }
      return {
        name: item.name,
        low: new Date(stats.data_date_start).getTime(),
        high: new Date(stats.data_date_end).getTime()
      };
    });

    countries.sort(function (a, b) {
      if (lengthOfTimeSeriesOrder === 'value') {
        return a.low - b.low;
      }
      return a.name.localeCompare(b.name);
    });

    let categories = [];
    let data = [];
    $.each(countries, function (index, country) {
      let isOdd = categories.length % 2 === 0;
      categories.push(country.name);
      data.push({
        low: country.low,
        high: country.high,
        color: isOdd ? primaryColor : secondaryColor
      });
    });

    $('#dashboard-length-of-time-series-loading').addClass('hidden');

    if (!categories.length) {
      if (lengthOfTimeSeriesChart) {
        lengthOfTimeSeriesChart.destroy();
        lengthOfTimeSeriesChart = null;
      }
      $('#dashboard-length-of-time-series-empty').removeClass('hidden');
      return;
    }
    $('#dashboard-length-of-time-series-empty').addClass('hidden');

    lengthOfTimeSeriesChart = Highcharts.chart(
      'dashboard-length-of-time-series', {
        chart: {
          type: 'columnrange',
          inverted: true,
          height: Math.max(120, categories.length * 20 + 80)
        },
        title: { text: null },
        xAxis: {
          categories: categories,
          lineWidth: 0,
          tickLength: 0,
          opposite: true,
          labels: {
            align: 'left',
            x: 0,
            useHTML: true,
            formatter: function () {
              let point = data[this.pos];
              let color = point ? point.color : undefined;
              return '<span style="font-weight:900;color:' + color + '">' +
                this.value + '</span>';
            }
          }
        },
        yAxis: {
          type: 'datetime',
          title: { text: 'Date' },
          endOnTick: false,
          maxPadding: 0.02
        },
        legend: { enabled: false },
        plotOptions: {
          columnrange: {
            groupPadding: 0,
            pointPadding: 0
          }
        },
        tooltip: {
          pointFormatter: function () {
            return (
              Highcharts.dateFormat('%Y-%m-%d', this.low) +
              ' - ' +
              Highcharts.dateFormat('%Y-%m-%d', this.high)
            );
          }
        },
        series: [{
          name: 'Length of time series',
          data: data
        }]
      });
  }

  function getNumberOfStationsRange() {
    switch (Number(selectedDashboardNumberStations)) {
      case 1:
        return { min: 0, max: 100 };
      case 2:
        return { min: 100, max: 1000 };
      case 3:
        return { min: 1000, max: 10000 };
      case 4:
        return { min: 10000, max: Infinity };
      default:
        return { min: 0, max: Infinity };
    }
  }

  function renderNumberOfStationsChart() {
    let dataType = getActiveDataTypes();
    let showGGMN = dataType.showGGMN;
    let showObservationsRepository = dataType.showObservationsRepository;
    let range = getNumberOfStationsRange();

    let items = getChartItems(
      numberOfStationsGroupBy, showGGMN, showObservationsRepository
    );
    let countries = $.map(items, function (item) {
      let stats = item.stats;
      let countWell = stats ? (stats.count_well || 0) : 0;
      if (countWell < range.min || countWell >= range.max) {
        return null;
      }
      return { name: item.name, countWell: countWell };
    });

    countries.sort(function (a, b) {
      if (numberOfStationsOrder === 'value') {
        return b.countWell - a.countWell;
      }
      return a.name.localeCompare(b.name);
    });

    let themeColors = getThemeColors();

    let categories = [];
    let data = [];
    $.each(countries, function (index, country) {
      let isOdd = categories.length % 2 === 0;
      categories.push(country.name);
      data.push({
        y: country.countWell,
        color: isOdd ? themeColors.primary : themeColors.secondary
      });
    });

    $('#dashboard-number-of-stations-loading').addClass('hidden');

    if (!categories.length) {
      if (numberOfStationsChart) {
        numberOfStationsChart.destroy();
        numberOfStationsChart = null;
      }
      $('#dashboard-number-of-stations-empty').removeClass('hidden');
      return;
    }
    $('#dashboard-number-of-stations-empty').addClass('hidden');

    numberOfStationsChart = Highcharts.chart(
      'dashboard-number-of-stations', {
        chart: {
          type: 'bar',
          height: Math.max(120, categories.length * 20 + 80)
        },
        title: { text: null },
        xAxis: {
          categories: categories,
          lineWidth: 0,
          tickLength: 0,
          labels: {
            useHTML: true,
            formatter: function () {
              let point = data[this.pos];
              let color = point ? point.color : undefined;
              return '<span style="font-weight:900;color:' + color + '">' +
                this.value + '</span>';
            }
          }
        },
        yAxis: {
          title: { text: 'Number of stations' }
        },
        legend: { enabled: false },
        plotOptions: {
          bar: {
            groupPadding: 0,
            pointPadding: 0
          }
        },
        series: [{
          name: 'Number of stations',
          data: data
        }]
      });
  }

  function renderQualityStatValues(values) {
    $.each(QUALITY_STAT_FIELDS, function (apiKey, statKey) {
      let $cell = $('[data-stat="' + statKey + '"]');
      let from = WellDashboardUtils.parseNumber($cell.text());
      let to = Number((values || {})[apiKey]) || 0;
      WellDashboardUtils.animateStat($cell, from, to, ANIMATION_DURATION);
    });
  }

  function renderQualityStats() {
    // Debounce: renderStats() can fire in quick succession (toggle
    // clicks, country select2 changes), so wait a beat and cancel
    // whatever was scheduled/in-flight before, instead of hammering
    // the endpoint on every call.
    if (qualityStatsDebounceTimer) {
      clearTimeout(qualityStatsDebounceTimer);
      qualityStatsDebounceTimer = null;
    }
    if (qualityStatsXhr) {
      qualityStatsXhr.abort();
      qualityStatsXhr = null;
    }
    $('#dashboard-quality-loading').removeClass('hidden');
    $('#dashboard-quality-table').addClass('hidden');

    qualityStatsDebounceTimer = setTimeout(function () {
      qualityStatsDebounceTimer = null;

      let dataType = getActiveDataTypes();
      let showGGMN = dataType.showGGMN;
      let showObservationsRepository = dataType.showObservationsRepository;

      $('#dashboard-quality-error').addClass('hidden');

      let selectedIds = filterMode === 'organisations'
        ? selectedOrganisations
        : selectedCountries;

      if ((!showGGMN && !showObservationsRepository) || !selectedIds.length) {
        renderQualityStatValues({});
        $('#dashboard-quality-loading').addClass('hidden');
        $('#dashboard-quality-table').removeClass('hidden');
        return;
      }

      let requestData = filterMode === 'organisations'
        ? { organisation_ids: selectedOrganisations }
        : { country_ids: selectedCountries };
      if (!(showGGMN && showObservationsRepository)) {
        requestData.data_type = showGGMN
          ? 'GGMN'
          : 'Groundwater Observations Repository';
      }

      let csrfMatch = document.cookie.match(/(^|;)\s*csrftoken=([^;]+)/);
      let csrfToken = csrfMatch ? csrfMatch[2] : '';

      qualityStatsXhr = $.ajax({
        url: qualityControlStatisticUrl,
        method: 'POST',
        dataType: 'json',
        contentType: 'application/json',
        data: JSON.stringify(requestData),
        beforeSend: function (xhr) {
          xhr.setRequestHeader('X-CSRFToken', csrfToken);
        }
      }).done(function (response) {
        renderQualityStatValues(response);
        $('#dashboard-quality-loading').addClass('hidden');
        $('#dashboard-quality-table').removeClass('hidden');
      }).fail(function (jqXHR, textStatus) {
        if (textStatus === 'abort') {
          return;
        }
        $('#dashboard-quality-loading').addClass('hidden');
        $('#dashboard-quality-error').removeClass('hidden');
      }).always(function () {
        qualityStatsXhr = null;
      });
    }, QUALITY_STATS_DEBOUNCE_DELAY);
  }

  /** Render a select2 multi-select component */
  function renderFilterSelect($container, id, items, placeholder, onChange) {
    $container.html(`
        <div class="select-data-action">
          <span class="selected-count">0 selected</span>
          <div class="select-all">Select all</div>
          <div class="clear-all">Clear all</div>
        </div>
        <select class="form-control" id="${id}" multiple=""></select>
    `);
    let $select = $container.find('select');
    let $selectedCount = $container.find('.selected-count');
    $.each(items, function (index, item) {
      $select.append(new Option(item.name, item.id));
    });
    $select.select2({ placeholder: placeholder });

    function updateSelectedCount() {
      $selectedCount.text(($select.val() || []).length + ' selected');
    }

    updateSelectedCount();
    $select.on('change.select2', updateSelectedCount);
    $select.on('change', function () {
      onChange($select.val() || []);
    });
    $container.find('.select-all').on('click', function () {
      $select.val(items.map(function (item) {
        return String(item.id);
      })).trigger('change');
    });
    $container.find('.clear-all').on('click', function () {
      $select.val([]).trigger('change');
    });
    return $select;
  }

  function initFilterTabs() {
    let $tabs = $('#dashboard-filter .dashboard-filter-tab');
    $tabs.on('click', function () {
      let mode = $(this).data('filter');
      if (mode === filterMode) {
        return;
      }
      filterMode = mode;
      $tabs.removeClass('active').attr('aria-selected', 'false');
      $(this).addClass('active').attr('aria-selected', 'true');
      $('#dashboard-filter .dashboard-filter-panel').each(function () {
        $(this).toggleClass('hidden', $(this).data('filter') !== mode);
      });
      renderStats();
    });
  }

  function initWellDashboard(
    organisationStatisticUrl, countryStatisticUrl, qualityControlUrl
  ) {
    let dataType = getActiveDataTypes();
    let showGGMN = dataType.showGGMN;
    let showObservationsRepository = dataType.showObservationsRepository;

    qualityControlStatisticUrl = qualityControlUrl;

    // Init toggle data type
    $('#dashboard-data-type .dashboard-toggle').on('click', function () {
      $(this).toggleClass('active');
      renderStats();
    });

    // Init toggle number of stations
    $('.dashboard-number-stations button').on('click', function () {
      const id = $(this).attr('id');
      selectedDashboardNumberStations = id.replace('dashboard-number-stations-', '');
      $('.dashboard-number-stations button').removeClass('active');
      $(this).addClass('active');
      renderNumberOfStationsChart();
    });

    // Init order-by toggle for the number of stations chart
    let $numberOfStationsOrder = $(
      '.order-options[data-chart="number-of-stations"] [data-order]'
    );
    $numberOfStationsOrder.on('click', function () {
      numberOfStationsOrder = $(this).data('order');
      $numberOfStationsOrder.removeClass('active');
      $(this).addClass('active');
      renderNumberOfStationsChart();
    });

    // Init group-by toggle for the number of stations chart
    let $numberOfStationsGroup = $(
      '.order-options[data-chart="number-of-stations"] [data-group]'
    );
    $numberOfStationsGroup.on('click', function () {
      numberOfStationsGroupBy = $(this).data('group');
      $numberOfStationsGroup.removeClass('active');
      $(this).addClass('active');
      renderNumberOfStationsChart();
    });

    // Init group-by toggle for the length of time series chart
    let $lengthOfTimeSeriesGroup = $(
      '.order-options[data-chart="length-of-time-series"] [data-group]'
    );
    $lengthOfTimeSeriesGroup.on('click', function () {
      lengthOfTimeSeriesGroupBy = $(this).data('group');
      $lengthOfTimeSeriesGroup.removeClass('active');
      $(this).addClass('active');
      renderLengthOfTimeSeriesChart();
    });

    // Init order-by toggle for the length of time series chart
    let $lengthOfTimeSeriesOrder = $(
      '.order-options[data-chart="length-of-time-series"] [data-order]'
    );
    $lengthOfTimeSeriesOrder.on('click', function () {
      lengthOfTimeSeriesOrder = $(this).data('order');
      $lengthOfTimeSeriesOrder.removeClass('active');
      $(this).addClass('active');
      renderLengthOfTimeSeriesChart();
    });

    $.when(
      $.ajax({ url: organisationStatisticUrl, dataType: 'json' }),
      $.ajax({ url: countryStatisticUrl, dataType: 'json' })
    ).done(function (organisationResponse, countryResponse) {
      allOrganisations = (organisationResponse[0] || {}).organisations
        || [];

      allCountries = (countryResponse[0] || {}).countries || [];
      $.each(allCountries, function (index, country) {
        countryNames[String(country.id)] = country.name;
      });
      allCountries = allCountries.filter(country => {
        const stats = countryStats(
          country, showGGMN, showObservationsRepository
        ) || {};
        return stats.count_well > 0;
      })

      // Organisations without wells are kept too, so the organisation
      // count matches the one shown when filtering by countries.
      filterOptionOrganisations = allOrganisations.filter(organisation => {
        return organisation.is_ggmn ? showGGMN : showObservationsRepository;
      }).sort((a, b) => a.name.localeCompare(b.name));

      let selectedDefaults = function (items) {
        return items.map(function (item) {
          return String(item.id);
        });
      };

      // Select everything by default, then render once.
      selectedCountries = selectedDefaults(allCountries);
      selectedOrganisations = selectedDefaults(filterOptionOrganisations);

      renderFilterSelect(
        $('#countries-data'), 'id_countries', allCountries,
        'Select countries.',
        function (ids) {
          selectedCountries = ids;
          if (filterMode === 'countries') {
            renderStats();
          }
        }
      ).val(selectedCountries).trigger('change.select2');

      renderFilterSelect(
        $('#organisations-data'), 'id_organisations',
        filterOptionOrganisations, 'Select organisations.',
        function (ids) {
          selectedOrganisations = ids;
          if (filterMode === 'organisations') {
            renderStats();
          }
        }
      ).val(selectedOrganisations).trigger('change.select2');

      initFilterTabs();
      renderStats();

      $('#dashboard-loading').addClass('hidden');
      $('#dashboard-table').removeClass('hidden');
    }).fail(function () {
      $('#dashboard-loading').addClass('hidden');
      $('#dashboard-error').removeClass('hidden');
    });
  }

  window.initWellDashboard = initWellDashboard;
})(jQuery);